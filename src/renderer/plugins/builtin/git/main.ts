import { LazyMonacoDiffEditor as MonacoDiffEditorLazy } from '../canvas/LazyMonacoDiffEditor';
import { useOperationReceipt } from '../../../utils/use-operation-receipt';
import React, { useEffect, useState, useCallback, useRef, useMemo, useSyncExternalStore } from 'react';
import type { PluginContext, PluginAPI, PluginModule } from '../../../../shared/plugin-types';
import type { GitInfo, GitLogEntry, GitStatusFile } from '../../../../shared/types';
import type { RemoteWorktreeEntry } from '../../../../shared/remote-worktree';
import { GitStatusReadError } from './GitStatusReadError';
import { gitState, gitStateFor, gitWorktreeSelection, resetScopedGitState } from './state';
import { GitCanvasWidget } from './GitCanvasWidget';
import { useGitScope } from './useGitScope';
import { createGitOps, isRemoteProjectId, parseRemoteGitProject } from './remote-git';
import { listRemoteWorktrees, selectableWorktrees, unownedWorktrees } from '../canvas/remote-worktrees';

const GIT_POLL_INTERVAL_MS = 3000;
const COMMIT_UNREADABLE = 'Couldn\u2019t read this commit\u2019s files.';

// ── Status helpers ───────────────────────────────────────────────────

interface StatusInfo {
  label: string;
  color: string;
  short: string;
}

function statusInfo(code: string): StatusInfo {
  const c = code.trim();
  if (c === '??' || c === '?') return { label: 'Untracked', color: 'text-ctp-accent', short: 'U' };
  if (c.startsWith('A') || c === 'A') return { label: 'Added', color: 'text-ctp-green', short: 'A' };
  if (c.startsWith('D') || c === 'D') return { label: 'Deleted', color: 'text-ctp-red', short: 'D' };
  if (c.startsWith('M') || c === 'M') return { label: 'Modified', color: 'text-ctp-yellow', short: 'M' };
  if (c.startsWith('R')) return { label: 'Renamed', color: 'text-ctp-mauve', short: 'R' };
  if (c.startsWith('C')) return { label: 'Copied', color: 'text-ctp-info', short: 'C' };
  return { label: 'Changed', color: 'text-ctp-overlay0', short: '~' };
}

// ── Activate / Deactivate ────────────────────────────────────────────

/** Set by the mounted panel so the `refresh` command can re-fetch on demand. */
let refreshAction: (() => void) | null = null;

export function activate(ctx: PluginContext, api: PluginAPI): void {
  ctx.subscriptions.push(
    api.commands.register('refresh', () => refreshAction?.()),
  );

  ctx.subscriptions.push(
    api.canvas.registerWidgetType({
      id: 'git-status',
      component: GitCanvasWidget,
      generateDisplayName: (metadata) => {
        if (metadata.worktreePath && typeof metadata.worktreePath === 'string') {
          const segments = metadata.worktreePath.replace(/\/+$/, '').split('/');
          return segments[segments.length - 1] || 'Git Status';
        }
        return 'Git Status';
      },
    }),
  );
}

export function deactivate(): void {
  refreshAction = null;
  gitState.reset();
  resetScopedGitState();
}

// ── Shared hook ──────────────────────────────────────────────────────

function useGitState(gitState: ReturnType<typeof gitStateFor>) {
  const subscribe = useCallback((cb: () => void) => gitState.subscribe(cb), [gitState]);
  const getGitInfo = useCallback(() => gitState.gitInfo, [gitState]);
  const getCommitLog = useCallback(() => gitState.commitLog, [gitState]);
  const getSelectedFile = useCallback(() => gitState.selectedFile, [gitState]);
  const getSelectedCommit = useCallback(() => gitState.selectedCommit, [gitState]);
  const getCommitMessage = useCallback(() => gitState.commitMessage, [gitState]);
  const getExpandedSections = useCallback(() => gitState.expandedSections, [gitState]);
  const getSelectedCommitFiles = useCallback(() => gitState.selectedCommitFiles, [gitState]);
  const getSelectedCommitUnreadable = useCallback(() => gitState.selectedCommitUnreadable, [gitState]);

  return {
    gitInfo: useSyncExternalStore(subscribe, getGitInfo),
    commitLog: useSyncExternalStore(subscribe, getCommitLog),
    selectedFile: useSyncExternalStore(subscribe, getSelectedFile),
    selectedCommit: useSyncExternalStore(subscribe, getSelectedCommit),
    commitMessage: useSyncExternalStore(subscribe, getCommitMessage),
    expandedSections: useSyncExternalStore(subscribe, getExpandedSections),
    selectedCommitFiles: useSyncExternalStore(subscribe, getSelectedCommitFiles),
    selectedCommitUnreadable: useSyncExternalStore(subscribe, getSelectedCommitUnreadable),
  };
}

function useSelectedGitWorktree(projectId: string | undefined): string | null {
  const subscribe = useCallback((cb: () => void) => gitWorktreeSelection.subscribe(cb), []);
  const get = useCallback(() => gitWorktreeSelection.get(projectId), [projectId]);
  return useSyncExternalStore(subscribe, get);
}

// ── Sidebar Panel ────────────────────────────────────────────────────

export function SidebarPanel({ api }: { api: PluginAPI }) {
  const scope = useGitScope(api.context.projectId);
  const remote = !!(api.context.projectId && isRemoteProjectId(api.context.projectId));
  const selectedWorktreeId = useSelectedGitWorktree(remote ? api.context.projectId : undefined);
  const targetKey = selectedWorktreeId
    ? JSON.stringify([api.context.projectId, 'worktree', selectedWorktreeId])
    : JSON.stringify([api.context.projectId, scope?.agentId, scope?.cwd ?? api.context.projectPath, scope?.blocked]);
  return h(ScopedSidebarPanel, { api, key: targetKey, targetKey, selectedWorktreeId });
}

function ScopedSidebarPanel({ api, targetKey, selectedWorktreeId }: { api: PluginAPI; targetKey: string; selectedWorktreeId: string | null }) {
  const gitState = gitStateFor(targetKey);
  const { gitInfo, commitLog, commitMessage, expandedSections } = useGitState(gitState);
  const projectId = api.context.projectId;
  // New chrome: the repository follows the sidebar selection (agent worktree or project root),
  // or an explicit host worktree selector override for remote projects (including unowned worktrees).
  const scope = useGitScope(projectId);
  const projectPath = scope?.cwd ?? (api.context.projectPath || '');
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [remoteWorktrees, setRemoteWorktrees] = useState<RemoteWorktreeEntry[]>([]);
  const remoteTarget = useMemo(() => parseRemoteGitProject(projectId), [projectId]);

  const git = useMemo(
    () => selectedWorktreeId
      ? createGitOps(projectPath, projectId, undefined, false, selectedWorktreeId)
      : createGitOps(projectPath, projectId, scope?.agentId, scope?.blocked),
    [projectPath, projectId, scope?.agentId, scope?.blocked, selectedWorktreeId],
  );

  const currentGit = useRef(git);
  currentGit.current = git;

  const fetchRemoteWorktrees = useCallback(() => {
    if (!remoteTarget) { setRemoteWorktrees([]); return; }
    let active = true;
    listRemoteWorktrees(remoteTarget.satelliteId, remoteTarget.origProjectId)
      .then((entries) => { if (active) setRemoteWorktrees(entries); })
      .catch(() => { if (active) setRemoteWorktrees([]); });
    return () => { active = false; };
  }, [remoteTarget]);

  // Fetch host worktrees before git log/info polling so selection options populate cleanly.
  useEffect(() => fetchRemoteWorktrees(), [fetchRemoteWorktrees]);

  // A different repository (scope change) invalidates the selected file and commit.
  const lastRepoRef = useRef(projectPath);
  useEffect(() => {
    if (lastRepoRef.current === projectPath) return;
    lastRepoRef.current = projectPath;
    gitState.setGitInfo(null);
    gitState.setCommitLog([]);
    gitState.setSelectedFile(null);
    gitState.setSelectedCommit(null);
    gitState.setSelectedCommitFiles([]);
  }, [projectPath]);

  const fetchGitInfo = useCallback(() => {
    if ((!projectPath && !projectId) || document.hidden) return;
    git.info().then((info: GitInfo) => {
      if (currentGit.current === git) gitState.setGitInfo(info);
    }).catch(() => {});
  }, [git, projectPath, projectId]);

  const fetchLog = useCallback(() => {
    if (!projectPath && !projectId) return;
    git.log(50, 0).then((log: GitLogEntry[]) => {
      if (currentGit.current === git) gitState.setCommitLog(log);
    }).catch(() => {});
  }, [git, projectPath, projectId]);

  // Initial fetch + polling
  useEffect(() => {
    fetchGitInfo();
    fetchLog();
    pollRef.current = setInterval(fetchGitInfo, GIT_POLL_INTERVAL_MS);
    const onVisibility = () => { if (!document.hidden) { fetchGitInfo(); fetchLog(); } };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [fetchGitInfo, fetchLog]);

  useEffect(() => {
    const refresh = () => { fetchRemoteWorktrees(); fetchGitInfo(); fetchLog(); };
    refreshAction = refresh;
    return () => { if (refreshAction === refresh) refreshAction = null; };
  }, [fetchRemoteWorktrees, fetchGitInfo, fetchLog]);

  const receipt = useOperationReceipt(targetKey);

  // Every mutation uses the same uncertain-outcome gate. Checks only read the original receipt.
  const handleStage = (filePath: string) => receipt.run(() => git.stage(filePath), fetchGitInfo);
  const handleUnstage = (filePath: string) => receipt.run(() => git.unstage(filePath), fetchGitInfo);
  const handleStageAll = () => receipt.run(() => git.stageAll(), fetchGitInfo);
  const handleUnstageAll = () => receipt.run(() => git.unstageAll(), fetchGitInfo);
  const handleCommit = () => {
    if (!commitMessage.trim()) return;
    return receipt.run(() => git.commit(commitMessage), (result) => {
      if (result.ok) { gitState.setCommitMessage(''); fetchGitInfo(); fetchLog(); }
    });
  };
  const handlePush = () => receipt.run(() => git.push(), fetchGitInfo);
  const handlePull = () => receipt.run(() => git.pull(), () => { fetchGitInfo(); fetchLog(); });

  const handleSelectFile = useCallback((filePath: string) => {
    gitState.setSelectedCommit(null);
    gitState.setSelectedFile(filePath);
  }, []);

  const handleSelectCommit = useCallback(async (hash: string) => {
    gitState.setSelectedFile(null);
    gitState.setSelectedCommit(hash);
    if (gitState.selectedCommitUnreadable) gitState.setSelectedCommitFiles([]);
    // A late reply for a commit that is no longer selected, or from another repository, is dropped.
    const stillSelected = () => currentGit.current === git && gitState.selectedCommit === hash;
    try {
      const detail = await git.showCommit(hash);
      if (stillSelected()) gitState.setSelectedCommitFiles(detail.files, !!detail.unreadable);
    } catch {
      if (stillSelected()) gitState.setSelectedCommitFiles([], true);
    }
  }, [git]);

  const handleCheckout = (branch: string) => receipt.run(() => git.checkout(branch), () => { fetchGitInfo(); fetchLog(); });
  const handleStash = () => receipt.run(() => git.stash(), fetchGitInfo);
  const handleStashPop = () => receipt.run(() => git.stashPop(), fetchGitInfo);

  const selectable = useMemo(() => selectableWorktrees(remoteWorktrees), [remoteWorktrees]);
  const showWorktreeSelector = !!remoteTarget && (selectable.length > 1 || unownedWorktrees(remoteWorktrees).length > 0 || !!selectedWorktreeId);

  const worktreeSelectorBar = showWorktreeSelector && h('div', { className: 'px-3 py-1.5 border-b border-surface-0 flex items-center gap-1.5' },
    h('select', {
      className: 'w-full h-7 px-1.5 text-xs bg-ctp-base text-ctp-subtext1 border border-surface-1 rounded-md cursor-pointer truncate focus-ring',
      value: selectedWorktreeId ?? '',
      onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
        if (projectId) gitWorktreeSelection.set(projectId, e.target.value || null);
      },
      'aria-label': 'Switch worktree',
      'data-testid': 'git-worktree-selector',
    },
      h('option', { value: '' }, scope?.label && !scope.blocked ? `Current (${scope.label})` : 'Project root'),
      ...selectable.map((wt) =>
        h('option', {
          key: wt.worktreeId,
          value: wt.worktreeId,
          title: wt.displayPath || wt.path,
        }, `${wt.isMain ? '/ (main)' : wt.label}${wt.branch ? ` [${wt.branch}]` : ''}`),
      ),
    ),
  );

  if (!gitInfo) {
    return h('div', { className: 'flex flex-col h-full bg-ctp-mantle' },
      worktreeSelectorBar,
      h('div', { className: 'flex flex-1 items-center justify-center text-ctp-subtext0 text-xs' }, receipt.message || 'Loading git status...'),
    );
  }

  if (!gitInfo.hasGit) {
    return h('div', { className: 'flex flex-col h-full bg-ctp-mantle' },
      worktreeSelectorBar,
      h('div', { className: 'flex flex-1 items-center justify-center text-ctp-overlay0 text-xs p-4 text-center' }, 'Not a git repository'),
    );
  }

  const status = gitInfo.statusError ? [] : gitInfo.status;
  const staged = status.filter((f) => f.staged);
  const unstaged = status.filter((f) => !f.staged && f.status !== '??' && f.status !== '?');
  const untracked = status.filter((f) => f.status === '??' || f.status === '?');

  return h('div', { className: 'flex flex-col h-full bg-ctp-mantle overflow-y-auto', 'data-testid': 'git-sidebar-panel' },
    worktreeSelectorBar,
    receipt.message && h('div', { role: 'status', className: 'px-3 py-2 text-xs text-ctp-warning', 'data-testid': 'git-operation-outcome' },
      receipt.message,
      receipt.pending && h('button', { className: 'ml-2 underline', disabled: receipt.busy, onClick: receipt.check }, 'Check outcome'),
    ),
    h('fieldset', { disabled: receipt.blocked, className: 'contents border-0 p-0 m-0 min-w-0' },
    // Branch header
    h('div', { className: 'px-3 py-2 border-b border-surface-0 flex items-center gap-2' },
      h('span', { className: 'text-xs font-medium text-ctp-text truncate' }, gitInfo.branch || 'Unknown branch'),
      gitInfo.ahead > 0 && h('span', { className: 'text-[9px] text-ctp-green' }, `↑${gitInfo.ahead}`),
      gitInfo.behind > 0 && h('span', { className: 'text-[9px] text-ctp-red' }, `↓${gitInfo.behind}`),
      h('span', { className: 'flex-1' }),
      h('button', { className: 'text-xs text-ctp-subtext0 hover:text-ctp-text px-1', onClick: handlePull, title: 'Pull', disabled: !gitInfo.branch }, '↓'),
      h('button', { className: 'text-xs text-ctp-subtext0 hover:text-ctp-text px-1', onClick: handlePush, title: 'Push', disabled: !gitInfo.branch }, '↑'),
    ),
    gitInfo.statusError && h(GitStatusReadError, { reason: gitInfo.statusError, onRetry: fetchGitInfo }),
    // Staged
    renderFileSection(gitState, 'Staged', 'staged', staged, expandedSections, handleSelectFile, handleUnstage, null),
    // Unstaged
    renderFileSection(gitState, 'Changes', 'unstaged', unstaged, expandedSections, handleSelectFile, null, handleStage),
    // Untracked
    renderFileSection(gitState, 'Untracked', 'untracked', untracked, expandedSections, handleSelectFile, null, handleStage),
    // Stage all / Unstage all buttons
    (staged.length > 0 || unstaged.length > 0 || untracked.length > 0) && h('div', { className: 'px-3 py-1 flex gap-1 border-b border-surface-0' },
      (unstaged.length > 0 || untracked.length > 0) && h('button', {
        className: 'text-xs px-2 py-0.5 rounded bg-surface-0 text-ctp-subtext0 hover:text-ctp-text transition-colors',
        onClick: handleStageAll,
      }, 'Stage All'),
      staged.length > 0 && h('button', {
        className: 'text-xs px-2 py-0.5 rounded bg-surface-0 text-ctp-subtext0 hover:text-ctp-text transition-colors',
        onClick: handleUnstageAll,
      }, 'Unstage All'),
    ),
    // Commit box
    staged.length > 0 && h('div', { className: 'px-3 py-2 border-b border-surface-0' },
      h('textarea', {
        className: 'w-full bg-ctp-base text-ctp-text text-[11px] rounded p-1.5 border border-surface-0 resize-none focus-ring',
        rows: 3,
        placeholder: 'Commit message...',
        value: commitMessage,
        onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => gitState.setCommitMessage(e.target.value),
        'data-testid': 'git-commit-message',
      }),
      h('button', {
        className: 'mt-1 w-full text-[11px] px-2 py-1 rounded bg-ctp-accent/20 text-ctp-accent hover:bg-ctp-accent/30 transition-colors disabled:opacity-40',
        onClick: handleCommit,
        disabled: !commitMessage.trim(),
        'data-testid': 'git-commit-btn',
      }, 'Commit'),
    ),
    // Branches section
    renderCollapseSection(gitState, 'Branches', 'branches', expandedSections, () =>
      h('div', { className: 'py-1' },
        gitInfo.branches.map((b) =>
          h('button', {
            key: b,
            className: `w-full text-left px-3 py-1 text-[11px] transition-colors ${
              b === gitInfo.branch ? 'text-ctp-text font-medium bg-surface-1' : 'text-ctp-subtext1 hover:bg-surface-0'
            }`,
            onClick: () => { if (b !== gitInfo.branch) handleCheckout(b); },
          }, b),
        ),
      ),
    ),
    // Stash section
    gitInfo.stashCount > 0 && renderCollapseSection(gitState, `Stash (${gitInfo.stashCount})`, 'stash', expandedSections, () =>
      h('div', { className: 'px-3 py-1 flex gap-1' },
        h('button', {
          className: 'text-xs px-2 py-0.5 rounded bg-surface-0 text-ctp-subtext0 hover:text-ctp-text transition-colors',
          onClick: handleStash,
        }, 'Stash'),
        h('button', {
          className: 'text-xs px-2 py-0.5 rounded bg-surface-0 text-ctp-subtext0 hover:text-ctp-text transition-colors',
          onClick: handleStashPop,
        }, 'Pop'),
      ),
    ),
    // Commit log section
    renderCollapseSection(gitState, 'History', 'log', expandedSections, () =>
      h('div', { className: 'py-1' },
        commitLog.map((entry) =>
          h('button', {
            key: entry.hash,
            className: `w-full text-left px-3 py-1.5 transition-colors ${
              gitState.selectedCommit === entry.hash ? 'bg-surface-1' : 'hover:bg-surface-0'
            }`,
            onClick: () => handleSelectCommit(entry.hash),
            'data-testid': `git-log-${entry.shortHash}`,
          },
            h('div', { className: 'text-[11px] text-ctp-text truncate' }, entry.subject),
            h('div', { className: 'text-[9px] text-ctp-overlay0 flex gap-2' },
              h('span', null, entry.shortHash),
              h('span', null, entry.author),
              h('span', null, entry.date),
            ),
          ),
        ),
      ),
    ),
    ),
  );
}

// ── Main Panel ───────────────────────────────────────────────────────

export function MainPanel({ api }: { api: PluginAPI }) {
  const scope = useGitScope(api.context.projectId);
  const remote = !!(api.context.projectId && isRemoteProjectId(api.context.projectId));
  const selectedWorktreeId = useSelectedGitWorktree(remote ? api.context.projectId : undefined);
  const targetKey = selectedWorktreeId
    ? JSON.stringify([api.context.projectId, 'worktree', selectedWorktreeId])
    : JSON.stringify([api.context.projectId, scope?.agentId, scope?.cwd ?? api.context.projectPath, scope?.blocked]);
  return h(ScopedMainPanel, { api, key: targetKey, targetKey, selectedWorktreeId });
}

function ScopedMainPanel({ api, targetKey, selectedWorktreeId }: { api: PluginAPI; targetKey: string; selectedWorktreeId: string | null }) {
  const gitState = gitStateFor(targetKey);
  const { gitInfo, selectedFile, selectedCommit, selectedCommitFiles, selectedCommitUnreadable } = useGitState(gitState);
  const projectId = api.context.projectId;
  // New chrome: the repository follows the sidebar selection (agent worktree or project root),
  // or an explicit remote worktree selector choice.
  const scope = useGitScope(projectId);
  const projectPath = scope?.cwd ?? (api.context.projectPath || '');
  const git = useMemo(
    () => selectedWorktreeId
      ? createGitOps(projectPath, projectId, undefined, false, selectedWorktreeId)
      : createGitOps(projectPath, projectId, scope?.agentId, scope?.blocked),
    [projectPath, projectId, scope?.agentId, scope?.blocked, selectedWorktreeId],
  );
  const [diffData, setDiffData] = useState<{ original: string; modified: string } | null>(null);
  const [loading, setLoading] = useState(false);
  // Tracks which (file, staged) combo is currently displayed. Used to distinguish
  // a real file switch (show "Loading diff...") from a background poll refresh
  // (silently update so the diff doesn't flash).
  const diffFetchKeyRef = useRef<string | null>(null);

  // Dynamic title
  useEffect(() => {
    if (selectedFile) {
      const name = selectedFile.split('/').pop() || selectedFile;
      api.window.setTitle(`Git — ${name}`);
    } else if (selectedCommit) {
      api.window.setTitle(`Git — ${selectedCommit.slice(0, 7)}`);
    } else {
      api.window.setTitle('Git');
    }
    return () => api.window.resetTitle();
  }, [api, selectedFile, selectedCommit]);

  // Fetch diff when file selected from working changes.
  //
  // Note: gitInfo is in the deps because we need to read the file's staged
  // status from it. Each git status poll (every GIT_POLL_INTERVAL_MS) creates
  // a new gitInfo object and re-runs this effect. To prevent the "Loading
  // diff..." flash on every poll, we only show the loading state when the
  // (file, staged) combo actually changes — background refreshes update
  // diffData silently.
  useEffect(() => {
    if (!selectedFile || (!projectPath && !projectId)) {
      setDiffData(null);
      setLoading(false);
      diffFetchKeyRef.current = null;
      return;
    }
    const file = gitInfo?.status.find((f) => f.path === selectedFile);
    const staged = file?.staged ?? false;
    const fetchKey = `${selectedFile}|${staged}`;
    const isFileSwitch = diffFetchKeyRef.current !== fetchKey;
    diffFetchKeyRef.current = fetchKey;
    if (isFileSwitch) {
      setLoading(true);
      setDiffData(null);
    }
    let cancelled = false;
    git.diff(selectedFile, staged)
      .then((data: { original: string; modified: string }) => {
        if (cancelled) return;
        // Only update diffData if it actually changed, to avoid Monaco re-renders.
        setDiffData((prev) => (prev && prev.original === data.original && prev.modified === data.modified ? prev : data));
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        if (isFileSwitch) setDiffData(null);
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [selectedFile, git, projectPath, projectId, gitInfo]);

  // Fetch diff when file selected from commit detail
  const [commitFilePath, setCommitFilePath] = useState<string | null>(null);
  useEffect(() => {
    if (!selectedCommit || !commitFilePath || (!projectPath && !projectId)) {
      if (selectedCommit && !commitFilePath) setDiffData(null);
      return;
    }
    setLoading(true);
    git.commitDiff(selectedCommit, commitFilePath)
      .then((data: { original: string; modified: string }) => { setDiffData(data); setLoading(false); })
      .catch(() => { setDiffData(null); setLoading(false); });
  }, [selectedCommit, commitFilePath, git, projectPath, projectId]);

  // Reset commit file when commit changes
  useEffect(() => {
    setCommitFilePath(null);
    setDiffData(null);
  }, [selectedCommit]);

  // Commit detail view
  if (gitInfo?.statusError && !selectedCommit) {
    return h(GitStatusReadError, { reason: gitInfo.statusError, onRetry: () => {
      git.info().then((info) => gitState.setGitInfo(info)).catch(() => {});
    } });
  }
  if (selectedCommit) {
    return h('div', { className: 'flex flex-col h-full bg-ctp-base', 'data-testid': 'git-main-panel' },
      h('div', { className: 'flex items-center gap-2 px-3 py-1.5 border-b border-surface-0 bg-ctp-mantle flex-shrink-0' },
        h('span', { className: 'text-xs font-medium text-ctp-text' }, `Commit ${selectedCommit.slice(0, 7)}`),
        !selectedCommitUnreadable && h('span', { className: 'text-[9px] text-ctp-subtext0' }, `${selectedCommitFiles.length} files`),
      ),
      selectedCommitUnreadable
        ? h('p', { role: 'alert', className: 'p-3 text-xs text-ctp-error' }, COMMIT_UNREADABLE)
        : h('div', { className: 'flex flex-1 min-h-0' },
        h('div', { className: 'w-48 flex-shrink-0 overflow-y-auto border-r border-surface-0 bg-ctp-mantle/30' },
          selectedCommitFiles.map((f) => {
            const info = statusInfo(f.status);
            const name = f.path.split('/').pop() || f.path;
            return h('button', {
              key: f.path,
              className: `w-full text-left px-2 py-1 text-[11px] transition-colors ${
                commitFilePath === f.path ? 'bg-surface-1' : 'hover:bg-surface-0'
              }`,
              onClick: () => setCommitFilePath(f.path),
            },
              h('span', { className: `${info.color} mr-1` }, info.short),
              h('span', { className: 'truncate text-ctp-text' }, name),
            );
          }),
        ),
        h('div', { className: 'flex-1 min-w-0' },
          loading
            ? h('div', { className: 'flex items-center justify-center h-full text-ctp-subtext0 text-xs' }, 'Loading diff...')
            : diffData
              ? h(MonacoDiffEditorLazy, { original: diffData.original, modified: diffData.modified, filePath: commitFilePath || '' })
              : h('div', { className: 'flex items-center justify-center h-full text-ctp-overlay0 text-xs' }, 'Select a file to view diff'),
        ),
      ),
    );
  }

  // Working tree diff view
  return h('div', { className: 'flex flex-col h-full bg-ctp-base', 'data-testid': 'git-main-panel' },
    h('div', { className: 'flex items-center gap-2 px-3 py-1.5 border-b border-surface-0 bg-ctp-mantle flex-shrink-0' },
      h('span', { className: 'text-xs font-medium text-ctp-text' },
        selectedFile ? selectedFile.split('/').pop() || selectedFile : 'Git',
      ),
      selectedFile && h('span', { className: 'text-[9px] text-ctp-subtext0 truncate' }, selectedFile),
    ),
    h('div', { className: 'flex-1 min-h-0' },
      loading
        ? h('div', { className: 'flex items-center justify-center h-full text-ctp-subtext0 text-xs' }, 'Loading diff...')
        : diffData
          ? h(MonacoDiffEditorLazy, { original: diffData.original, modified: diffData.modified, filePath: selectedFile || '' })
          : h('div', { className: 'flex items-center justify-center h-full text-ctp-overlay0 text-xs' },
              selectedFile ? 'Loading...' : 'Select a file to view diff',
            ),
    ),
  );
}

// ── Helpers ──────────────────────────────────────────────────────────

const h = React.createElement;



function renderFileSection(
  gitState: ReturnType<typeof gitStateFor>,
  title: string,
  sectionKey: string,
  files: GitStatusFile[],
  expandedSections: Record<string, boolean>,
  onSelect: (path: string) => void,
  onSecondaryAction: ((path: string) => void) | null,
  onPrimaryAction: ((path: string) => void) | null,
) {
  if (files.length === 0) return null;
  const expanded = expandedSections[sectionKey] !== false;
  return h(React.Fragment, null,
    h('button', {
      className: 'w-full flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-ctp-subtext0 uppercase tracking-wider border-b border-surface-0 hover:bg-surface-0',
      onClick: () => gitState.toggleSection(sectionKey),
    },
      h('span', { className: `transition-transform ${expanded ? 'rotate-90' : ''}` }, '▸'),
      `${title} (${files.length})`,
    ),
    expanded && h('div', { className: 'border-b border-surface-0' },
      files.map((file) => {
        const info = statusInfo(file.status);
        const name = file.path.split('/').pop() || file.path;
        const dir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
        return h('div', {
          key: file.path,
          className: `flex items-center gap-1 px-3 py-1 cursor-pointer transition-colors ${
            gitState.selectedFile === file.path ? 'bg-surface-1' : 'hover:bg-surface-0'
          }`,
          onClick: () => onSelect(file.path),
        },
          h('span', { className: `w-3 text-center text-[9px] font-bold flex-shrink-0 ${info.color}` }, info.short),
          h('div', { className: 'flex-1 min-w-0' },
            h('div', { className: 'text-[11px] text-ctp-text truncate' }, name),
            dir && h('div', { className: 'text-[8px] text-ctp-overlay0 truncate' }, dir),
          ),
          onSecondaryAction && h('button', {
            className: 'text-[9px] text-ctp-subtext0 hover:text-ctp-text px-1 flex-shrink-0',
            onClick: (e: React.MouseEvent) => { e.stopPropagation(); onSecondaryAction(file.path); },
            title: 'Unstage',
          }, '−'),
          onPrimaryAction && h('button', {
            className: 'text-[9px] text-ctp-subtext0 hover:text-ctp-text px-1 flex-shrink-0',
            onClick: (e: React.MouseEvent) => { e.stopPropagation(); onPrimaryAction(file.path); },
            title: 'Stage',
          }, '+'),
        );
      }),
    ),
  );
}

function renderCollapseSection(
  gitState: ReturnType<typeof gitStateFor>,
  title: string,
  sectionKey: string,
  expandedSections: Record<string, boolean>,
  renderContent: () => React.ReactNode,
) {
  const expanded = expandedSections[sectionKey] !== false;
  return h(React.Fragment, null,
    h('button', {
      className: 'w-full flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-ctp-subtext0 uppercase tracking-wider border-b border-surface-0 hover:bg-surface-0',
      onClick: () => gitState.toggleSection(sectionKey),
    },
      h('span', { className: `transition-transform ${expanded ? 'rotate-90' : ''}` }, '▸'),
      title,
    ),
    expanded && h('div', { className: 'border-b border-surface-0' }, renderContent()),
  );
}

// Compile-time type assertion
const _: PluginModule = { activate, deactivate, MainPanel, SidebarPanel };
void _;
