import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { GitDiffPane, useWorkingTreeDiff } from './GitDiffPane';
import type { CanvasWidgetComponentProps } from '../../../../shared/plugin-types';
import type { GitInfo, GitWorktreeEntry } from '../../../../shared/types';
import type { RemoteWorktreeEntry } from '../../../../shared/remote-worktree';
import { createGitTarget, refreshGitStatus, subscribeGitStatus } from './git-status-poll';
import { statusInfo } from './status-info';
import { GitStatusPane, partitionGitStatus, useGitSelectionPersistence } from './GitStatusPane';
import { isRemoteProjectId, parseNamespacedId } from '../../../stores/remoteProjectStore';
import { listRemoteWorktrees, selectableWorktrees } from '../canvas/remote-worktrees';
import { Spinner } from '../../../components/Spinner';
import { GitStatusReadError } from './GitStatusReadError';
import { WidgetPicker, projectRows } from '../canvas/WidgetPicker';

export { statusInfo };

const diffLoadingView = (
  <div className="flex items-center justify-center h-full text-ctp-subtext0 text-xs">
    <div className="flex items-center gap-2">
      <Spinner size="sm" />
      Loading diff…
    </div>
  </div>
);

// ── Component ───────────────────────────────────────────────────────

export function GitCanvasWidget({ widgetId: _widgetId, api, metadata, onUpdateMetadata, size }: CanvasWidgetComponentProps) {
  const isAppMode = api.context.mode === 'app';
  const projects = useMemo(() => api.projects.list(), [api]);

  const projectId = (metadata.projectId as string) || (isAppMode ? undefined : api.context.projectId);
  const worktreePath = metadata.worktreePath as string | undefined;
  const worktreeId = metadata.worktreeId as string | undefined;
  const isRemote = !!(projectId && isRemoteProjectId(projectId));
  const remoteParts = useMemo(() => (isRemote && projectId ? parseNamespacedId(projectId) : null), [isRemote, projectId]);

  const activeProject = useMemo(
    () => projectId ? projects.find((p) => p.id === projectId) : null,
    [projects, projectId],
  );

  const effectivePath = worktreePath || activeProject?.path;
  const [gitInfo, setGitInfo] = useState<GitInfo | null>(null);
  const [localWorktrees, setLocalWorktrees] = useState<GitWorktreeEntry[]>([]);
  const [remoteWorktrees, setRemoteWorktrees] = useState<RemoteWorktreeEntry[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let active = true;
    if (isRemote) {
      setLocalWorktrees([]);
      if (!remoteParts?.satelliteId || !remoteParts.agentId) { setRemoteWorktrees([]); return; }
      listRemoteWorktrees(remoteParts.satelliteId, remoteParts.agentId)
        .then((entries) => { if (active) setRemoteWorktrees(entries); })
        .catch(() => { if (active) setRemoteWorktrees([]); });
      return () => { active = false; };
    }
    setRemoteWorktrees([]);
    if (!activeProject?.path || !window.clubhouse?.git?.listWorktrees) { setLocalWorktrees([]); return; }
    window.clubhouse.git.listWorktrees(activeProject.path)
      .then((entries: GitWorktreeEntry[]) => { if (active) setLocalWorktrees(entries); })
      .catch(() => { if (active) setLocalWorktrees([]); });
    return () => { active = false; };
  }, [isRemote, remoteParts, activeProject?.path]);

  const worktreeChoices = useMemo(() => {
    if (isRemote) {
      return selectableWorktrees(remoteWorktrees).map((wt) => ({
        value: wt.worktreeId,
        label: wt.isMain ? '/ (main)' : wt.label,
        branch: wt.branch,
        title: wt.displayPath || wt.path,
      }));
    }
    return localWorktrees.map((wt) => ({
      value: wt.path,
      label: wt.isBare ? '/ (main)' : wt.label,
      branch: wt.branch,
      title: wt.path,
    }));
  }, [isRemote, remoteWorktrees, localWorktrees]);

  const target = useMemo(() => {
    if (isRemote && projectId) {
      if (worktreeId) return createGitTarget('__remote__', projectId, undefined, false, worktreeId);
      if (worktreePath && !metadata.agentId) return null;
      return effectivePath ? createGitTarget(effectivePath, projectId, metadata.agentId as string | undefined) : null;
    }
    return effectivePath ? createGitTarget(effectivePath, projectId, metadata.agentId as string | undefined) : null;
  }, [effectivePath, projectId, metadata.agentId, isRemote, worktreePath, worktreeId]);
  const git = target?.git ?? null;

  // Status comes from the poll shared with other views of this folder.
  useEffect(() => {
    setGitInfo(null);
    setSelectedFile(null);
    if (!target) return;
    return subscribeGitStatus(target, setGitInfo);
  }, [target]);

  // Clear selection when the file genuinely disappears from status — but tolerate
  // transient/empty poll results so a flaky read doesn't reset the diff view.
  useGitSelectionPersistence(gitInfo, selectedFile, () => setSelectedFile(null));

  // The selected file's diff. It needs the file's staged status, and each new
  // status re-reads it.
  const selectedStatus = gitInfo?.status.find((f) => f.path === selectedFile);
  const { diff: diffData, loading: diffLoading } = useWorkingTreeDiff({
    git,
    filePath: selectedFile,
    staged: selectedStatus ? selectedStatus.staged : null,
    revision: gitInfo,
  });

  const handleSelectProject = useCallback((pid: string) => {
    onUpdateMetadata({ projectId: pid, worktreePath: null, worktreeId: null });
  }, [onUpdateMetadata]);

  const handleSelectWorktree = useCallback((value: string) => {
    if (isRemote) {
      onUpdateMetadata({ worktreeId: value || null, worktreePath: null, agentId: null });
    } else {
      onUpdateMetadata({ worktreePath: value || null, worktreeId: null });
    }
  }, [isRemote, onUpdateMetadata]);

  const toggleSection = useCallback((key: string) => {
    setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  // Step 1: Project picker
  if (!projectId) {
    return (
      <WidgetPicker
        searchPlaceholder="Find a project"
        emptyText="No projects open"
        sections={[{ id: 'projects', rows: projectRows(projects, handleSelectProject, { testIdPrefix: 'project-picker-' }) }]}
      />
    );
  }

  if (!gitInfo) {
    return (
      <div className="flex items-center justify-center h-full text-ctp-subtext0 text-xs">
        <div className="flex items-center gap-2">
          <Spinner size="sm" />
          Loading git status…
        </div>
      </div>
    );
  }

  if (gitInfo.statusError) return <GitStatusReadError reason={gitInfo.statusError} onRetry={() => { if (target) refreshGitStatus(target); }} />;

  if (!gitInfo.hasGit) {
    return (
      <div className="flex items-center justify-center h-full text-ctp-overlay1 text-xs p-4 text-center">
        Not a git repository
      </div>
    );
  }

  const { staged, unstaged, untracked, totalChanges } = partitionGitStatus(gitInfo.status);

  // Compact mode: narrow width, just show the file list without diff pane
  const isCompact = size.width < 500;

  const fileSections = (
    <GitStatusPane host="card" staged={staged} unstaged={unstaged} untracked={untracked} collapsedSections={collapsedSections} selectedFile={selectedFile} onSelect={setSelectedFile} onToggle={toggleSection} />
  );

  return (
    <div className="flex flex-col h-full" data-testid="git-diff-widget">
      {/* Header */}
      <div className="h-[30px] flex items-center gap-2 px-3 border-b border-surface-0 flex-shrink-0">
        <span className="text-[13px] font-medium text-ctp-text truncate">{gitInfo.branch}</span>
        {worktreeChoices.length > 1 && (
          <select
            className="h-6 max-w-[160px] px-1.5 text-xs bg-ctp-base text-ctp-subtext1 border border-surface-1 rounded-md cursor-pointer truncate focus-ring"
            value={isRemote ? (worktreeId ?? '') : (worktreePath || activeProject?.path || '')}
            onChange={(e) => handleSelectWorktree(e.target.value)}
            aria-label="Switch worktree"
            data-testid="git-canvas-worktree-selector"
          >
            {isRemote && <option value="">Current</option>}
            {worktreeChoices.map((wt) => (
              <option key={wt.value} value={wt.value} title={wt.title}>
                {wt.label}
                {wt.branch ? ` [${wt.branch}]` : ''}
              </option>
            ))}
          </select>
        )}
        {(gitInfo.ahead > 0 || gitInfo.behind > 0) && (
          <span className="text-xs text-ctp-overlay1 flex-shrink-0" data-testid="git-ahead-behind">
            {[gitInfo.ahead > 0 && `${gitInfo.ahead} ahead`, gitInfo.behind > 0 && `${gitInfo.behind} behind`].filter(Boolean).join(', ')}
          </span>
        )}
        <span className="flex-1" />
        {totalChanges > 0 && (
          <span className="text-xs text-ctp-overlay1 truncate" data-testid="git-change-summary">
            {[
              staged.length > 0 && `${staged.length} staged`,
              unstaged.length > 0 && `${unstaged.length} changed`,
              untracked.length > 0 && `${untracked.length} untracked`,
            ].filter(Boolean).join(' · ')}
          </span>
        )}
      </div>

      {totalChanges === 0 ? (
        <div className="flex-1 flex items-center justify-center text-ctp-overlay1 text-xs">
          Working tree clean
        </div>
      ) : isCompact ? (
        /* Compact: file list only */
        <div className="flex-1 overflow-y-auto min-h-0" data-testid="file-list">
          {fileSections}
        </div>
      ) : (
        /* Full: file list + diff pane */
        <div className="flex flex-1 min-h-0">
          {/* File list */}
          <div className="w-52 flex-shrink-0 overflow-y-auto border-r border-surface-0" data-testid="file-list">
            {fileSections}
          </div>

          {/* Diff pane */}
          <div className="flex-1 min-w-0" data-testid="diff-pane">
            <GitDiffPane
              loading={diffLoading}
              diff={diffData}
              filePath={selectedFile}
              loadingView={diffLoadingView}
              editorFallback={diffLoadingView}
              emptyView={(
                <div className="flex items-center justify-center h-full text-ctp-overlay1 text-xs">
                  {selectedFile ? 'Loading…' : 'Select a file to see its diff'}
                </div>
              )}
            />
          </div>
        </div>
      )}
    </div>
  );
}
