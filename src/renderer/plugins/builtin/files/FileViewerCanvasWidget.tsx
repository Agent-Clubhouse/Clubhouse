import { RemoteSaveReconciliation } from '../../RemoteSaveReconciliation';
import { remoteFiles, remoteSaveNotice } from '../../remote-files';
// Canvas widget for file viewing — registered as plugin:files:file-viewer.
// Provides the same file browsing + Monaco editor experience as the
// built-in canvas FileCanvasView, but delivered through the v0.8 widget API
// so 1p widgets go through the same registration/validation path as 3p.

import React, { useState, useEffect, useMemo, useCallback, useId, useRef } from 'react';
import type { ChatFilePreview } from '../../../../shared/chat';
import { ANNEX_FILE_LIMITS } from '../../../../shared/annex-files';
import { canWatchExactly } from '../../../../shared/file-watch-noise';
import { UNSAVED_CHANGES_QUERY_EVENT } from '../../../../shared/unsaved-changes';
import { registerNavigationGuard } from '../../../stores/navigationGuard';
import { FileContentView, renderedFileView, type FileView } from '../../../features/files/FileContentView';
import { MAX_TEXT_SIZE, classifyFile, hasSourceToggle, loadFileContent, svgDataUrl, type LoadedContent } from '../../../features/files/file-kind';
import { rendererLog } from '../../renderer-logger';
import { PreviewBody } from '../../../features/agents/chat/rich/FileChips';
import { absoluteViewPath, isFileScopeDenied, isSameRootPath, joinRootPath } from '../../../utils/file-preview';
import type { CanvasWidgetComponentProps, PluginAPI } from '../../../../shared/plugin-types';
import type { GitWorktreeEntry, FileNode } from '../../../../shared/types';
import type { RemoteWorktreeEntry } from '../../../../shared/remote-worktree';
import { findRemoteWorktree, listRemoteWorktrees, openableWorktrees } from '../canvas/remote-worktrees';
import { useEditorSettingsStore } from '../../../../renderer/stores/editorSettingsStore';
import { CanvasFileTree } from '../canvas/CanvasFileTree';
import { ReadOnlyMonacoEditor } from '../canvas/ReadOnlyMonacoEditor';
import { ResizableSidebar } from '../canvas/ResizableSidebar';
import { useRemoteProject } from '../../../hooks/useRemoteProject';
import { RemoteComputerBadge } from '../../../features/annex/RemoteComputerBadge';
import { EmptyState } from '../../../components/EmptyState';
import { Button } from '../../../components/Button';
import { Toggle } from '../../../components/Toggle';
import { Tooltip } from '../../../components/Tooltip';
import { WidgetPicker, projectRows } from '../canvas/WidgetPicker';

/** A card's file as read. `preview` is set only when the path is outside the editable scope. */
type LoadedCardFile = LoadedContent & { preview?: ChatFilePreview };

/**
 * Unsaved text of each card's files, by card and file. Kept here so it outlives
 * a card that is unmounted (another canvas tab, another view) and reopens with it.
 * `disk` is the text it is compared with; `changedOnDisk` says the file moved on since.
 */
const drafts = new Map<string, { text: string; disk: string; changedOnDisk: boolean }>();

/** For tests. */
export function clearCanvasFileDrafts(): void {
  drafts.clear();
}

/** The editor drops a BOM and holds one kind of line ending: neither is an edit. */
function sameText(a: string, b: string): boolean {
  const held = (text: string) => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  return held(a) === held(b);
}

/** Record the file's text on disk; true while the card's unsaved text still differs from it. */
function noteDiskText(key: string, disk: string): boolean {
  const draft = drafts.get(key);
  if (!draft) return false;
  if (sameText(draft.text, disk)) {
    drafts.delete(key);
    return false;
  }
  if (!sameText(disk, draft.disk)) {
    draft.disk = disk;
    draft.changedOnDisk = true;
  }
  return true;
}

function isEditableType(type: string): boolean {
  return type === 'text' || hasSourceToggle(type);
}

let watchSequence = 0;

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

export function FileViewerCanvasWidget({ widgetId, api, metadata, onUpdateMetadata, size: _size }: CanvasWidgetComponentProps) {
  const isAppMode = api.context.mode === 'app';
  const projects = useMemo(() => api.projects.list(), [api]);
  const editorName = useEditorSettingsStore((s) => s.editorName);
  const loadEditorSettings = useEditorSettingsStore((s) => s.loadSettings);

  useEffect(() => { loadEditorSettings(); }, [loadEditorSettings]);

  // Loaded content is tagged with the file it was read from, so a late response
  // for a previously selected file can never be shown, edited or saved as another.
  const [loadedFile, setLoadedFile] = useState<(LoadedCardFile & { key: string; error?: boolean }) | null>(null);
  // Drafts live outside React; this redraws when one appears or goes.
  const [, setDraftRevision] = useState(0);
  const redrawDrafts = useCallback(() => setDraftRevision((n) => n + 1), []);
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
  // The source of a file this card can edit; null for anything else, or while loading.
  const fileContent = currentFile && !currentFile.error && !currentFile.preview && isEditableType(currentFile.fileType) ? currentFile.content : null;
  const draftKey = fileKey ? `${widgetId}\u0000${fileKey}` : null;
  const draft = draftKey ? drafts.get(draftKey) : undefined;
  const dirty = !!draft;
  const fileName = filePath?.split('/').pop() ?? '';
  const fileKeyRef = useRef(fileKey);
  fileKeyRef.current = fileKey;

  const readCurrentFile = useCallback(async (): Promise<LoadedCardFile> => {
    const path = filePath as string;
    const local = () => joinRootPath(rootPath, path);
    try {
      return await loadFileContent(path, {
        // telemetry-exempt: without a size the read decides, and reports its own failure.
        stat: async () => (remote.isRemote ? remoteFileApi!.stat(path) : window.clubhouse.file.stat(local())).catch((): undefined => undefined),
        readFile: () => (remote.isRemote ? remoteFileApi!.readFile(path) : readProjectFile(api, isAppMode, rootPath, path)),
        readBinary: () => (remote.isRemote ? remoteFileApi!.readBinary(path) : window.clubhouse.file.readBinary(local())),
        preview: remote.isRemote ? undefined : async () => (await window.clubhouse.file.preview(absoluteViewPath(rootPath, path)))?.preview,
      }, remote.isRemote ? ANNEX_FILE_LIMITS.stagedWriteBytes : MAX_TEXT_SIZE);
    } catch (err) {
      if (remote.isRemote || !isFileScopeDenied(err)) throw err;
      const { preview } = await window.clubhouse.file.preview(absoluteViewPath(rootPath, path));
      return { fileType: 'text', content: '', binaryData: '', preview };
    }
  }, [api, filePath, isAppMode, rootPath, remote.isRemote, remoteFileApi]);

  useEffect(() => {
    if (!filePath || !fileKey || (!remote.isRemote && (!activeProject || !rootPath)) || (remote.isRemote && !remoteFileApi)) {
      setLoadedFile(null);
      return;
    }
    setLoadedFile(null);
    let cancelled = false;
    readCurrentFile()
      .then((next) => {
        if (cancelled) return;
        noteDiskText(`${widgetId}\u0000${fileKey}`, next.content);
        setLoadedFile({ key: fileKey, ...next });
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadedFile({ key: fileKey, fileType: 'text', content: err instanceof Error ? err.message : 'Error reading file', binaryData: '', error: true });
      });
    return () => { cancelled = true; };
  }, [api, filePath, fileKey, activeProject, isAppMode, rootPath, remote, remoteFileApi]);

  // ── Changes made outside this card ────────────────────────────────
  // A clean file is reloaded; unsaved text is kept, and Save asks first. Another
  // computer's files aren't watched: its host refuses a save over a newer file.
  const reloadGeneration = useRef(0);
  const reloadRef = useRef<() => Promise<void>>(async () => {});
  reloadRef.current = async () => {
    if (!fileKey || !currentFile || currentFile.preview) return;
    const generation = ++reloadGeneration.current;
    let next: LoadedCardFile;
    try {
      next = await readCurrentFile();
    } catch {
      // telemetry-exempt: deleted or briefly unreadable; what's showing stays.
      return;
    }
    if (generation !== reloadGeneration.current || fileKeyRef.current !== fileKey) return;
    if (noteDiskText(`${widgetId}\u0000${fileKey}`, next.content)) return;
    setLoadedFile((prev) => {
      if (!prev || prev.key !== fileKey) return prev;
      const same = !prev.error && !next.media && prev.fileType === next.fileType && prev.content === next.content && prev.binaryData === next.binaryData;
      return same ? prev : { key: fileKey, ...next };
    });
  };

  const watchPath = !remote.isRemote && filePath && rootPath && currentFile && !currentFile.preview && canWatchExactly(filePath)
    ? joinRootPath(rootPath, filePath)
    : null;
  useEffect(() => {
    if (!watchPath) return undefined;
    const watchId = `canvas-file:${widgetId}:${++watchSequence}`;
    const onEvents = (_event: unknown, data: unknown) => {
      if ((data as { watchId?: string } | undefined)?.watchId === watchId) void reloadRef.current();
    };
    const report = (err: unknown) => rendererLog('app:plugins', 'warn', 'Canvas file watch failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
    window.clubhouse.file.onWatchEvent(onEvents);
    void Promise.resolve(window.clubhouse.file.watchStart(watchId, watchPath)).catch(report);
    return () => {
      window.clubhouse.file.offWatchEvent(onEvents);
      void Promise.resolve(window.clubhouse.file.watchStop(watchId)).catch(report);
    };
  }, [widgetId, watchPath]);

  // ── Unsaved edits ─────────────────────────────────────────────────
  const handleChange = useCallback((text: string) => {
    if (!draftKey || !fileKey || fileContent === null) return;
    const existing = drafts.get(draftKey);
    const disk = existing ? existing.disk : fileContent;
    if (sameText(text, disk)) {
      if (!drafts.delete(draftKey)) return;
      setLoadedFile((prev) => (prev && prev.key === fileKey ? { ...prev, content: disk } : prev));
      redrawDrafts();
    } else if (existing) {
      existing.text = text;
    } else {
      drafts.set(draftKey, { text, disk, changedOnDisk: false });
      redrawDrafts();
    }
  }, [draftKey, fileKey, fileContent, redrawDrafts]);

  /** Run a move away from this file, asking first when it has unsaved edits. */
  const leaveFile = useCallback((move: () => void) => {
    if (!draftKey || !drafts.has(draftKey)) {
      move();
      return;
    }
    void api.ui.showConfirm(`Your unsaved changes to "${fileName}" will be lost.`, { confirmLabel: 'Discard changes', destructive: true })
      .then((discard) => {
        if (!discard) return;
        drafts.delete(draftKey);
        redrawDrafts();
        move();
      });
  }, [api, draftKey, fileName, redrawDrafts]);

  // Opening another project, or closing or reloading the window, asks as the Files tab does.
  useEffect(() => {
    if (!dirty || !draftKey) return undefined;
    let waiting: Array<() => void> | null = null;
    const removeGuard = registerNavigationGuard({
      scope: 'project',
      blocks: () => drafts.has(draftKey),
      pending: () => waiting !== null,
      ask: (proceed) => {
        if (waiting) {
          waiting.push(proceed);
          return;
        }
        waiting = [proceed];
        void api.ui.showConfirm(`Your unsaved changes to "${fileName}" will be lost.`, { confirmLabel: 'Discard and leave', destructive: true })
          .then((leave) => {
            const queued = waiting ?? [];
            waiting = null;
            if (!leave) return;
            drafts.delete(draftKey);
            queued.forEach((run) => run());
          });
      },
    });
    const block = (event: Event) => { if (drafts.has(draftKey)) event.preventDefault(); };
    window.addEventListener('beforeunload', block);
    window.addEventListener(UNSAVED_CHANGES_QUERY_EVENT, block);
    return () => {
      removeGuard();
      window.removeEventListener('beforeunload', block);
      window.removeEventListener(UNSAVED_CHANGES_QUERY_EVENT, block);
    };
  }, [api, dirty, draftKey, fileName]);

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
    const select = () => {
      onUpdateMetadata({ filePath: fp, projectId: projectId ?? null });
      // A file with a rendered view opens in it
      if (hasSourceToggle(classifyFile(fp))) {
        setPreviewMode('preview');
      }
    };
    if (fp === filePath) select();
    else leaveFile(select);
  }, [onUpdateMetadata, projectId, filePath, leaveFile]);

  const handleSave = useCallback(async (content: string) => {
    // Only save over the file whose content is actually loaded
    if (!filePath || !fileKey || !draftKey || (!remote.isRemote && (!activeProject || !rootPath)) || fileContent === null) return;
    if (drafts.get(draftKey)?.changedOnDisk && !await api.ui.showConfirm(
      `"${fileName}" changed on disk since you started editing. Overwrite it with your version?`,
      { confirmLabel: 'Overwrite', destructive: true },
    )) return;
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
    const typedSince = drafts.get(draftKey);
    if (typedSince && !sameText(typedSince.text, content)) {
      // Edited while saving: the editor keeps the newer text, still unsaved.
      typedSince.disk = content;
      typedSince.changedOnDisk = false;
      return;
    }
    if (drafts.delete(draftKey)) redrawDrafts();
    setLoadedFile((prev) => (prev && prev.key === fileKey ? { ...prev, content, binaryData: prev.fileType === 'svg' ? svgDataUrl(content) : prev.binaryData } : prev));
  }, [api, isAppMode, rootPath, activeProject, filePath, fileKey, draftKey, fileContent, fileName, remote.isRemote, remoteFileApi, redrawDrafts]);

  const handleBackToProjects = useCallback(() => {
    leaveFile(() => {
      onUpdateMetadata({ projectId: null, filePath: null, rootPath: null });
      setLoadedFile(null);
    });
  }, [onUpdateMetadata, leaveFile]);

  const handleSelectWorktree = useCallback((wtPath: string) => {
    leaveFile(() => {
      onUpdateMetadata({ rootPath: wtPath, filePath: null });
      setLoadedFile(null);
    });
  }, [onUpdateMetadata, leaveFile]);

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

  const cardView = (): FileView => {
    if (!currentFile) return { kind: 'loading' };
    if (currentFile.error) return { kind: 'error', message: currentFile.content };
    if (currentFile.fileType === 'binary' || currentFile.fileType === 'too-large') return { kind: currentFile.fileType };
    if (currentFile.fileType === 'preview') {
      return {
        kind: 'slot',
        node: <PreviewBody preview={currentFile.media!} identity={fileKey!} target={{ path: filePath! }} showOpenHint={false} />,
      };
    }
    const shown = draft?.text ?? currentFile.content;
    const rendered = renderedFileView(
      // An SVG with unsaved edits previews them, not the URL of the saved file.
      { fileType: currentFile.fileType, content: shown, binaryData: currentFile.fileType === 'svg' ? '' : currentFile.binaryData },
      previewMode,
      { alt: fileName, identity: fileKey!, target: { path: filePath!, root: rootPath, projectId }, allowLocalFiles: !remote.isRemote },
    );
    return rendered ?? {
      kind: 'slot',
      node: (
        <ReadOnlyMonacoEditor
          value={currentFile.content}
          draft={draft?.text}
          filePath={filePath!}
          readOnly={readOnly}
          onSave={handleSave}
          onChange={handleChange}
        />
      ),
    };
  };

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
        {filePath && fileContent !== null && hasSourceToggle(currentFile!.fileType) && (
          <span className="flex items-center gap-0.5 flex-shrink-0" role="group" aria-label={currentFile!.fileType === 'html' ? 'HTML view' : currentFile!.fileType === 'svg' ? 'SVG view' : 'Markdown view'}>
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
          ) : filePath ? (
            <FileContentView host="card" view={cardView()} />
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
