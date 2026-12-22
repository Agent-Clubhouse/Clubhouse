import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ChangedFile } from '../../shared/chat-checkpoints';
import type { GitInfo } from '../../shared/types';
import { isRemoteAgentChanges, type RemoteAgentChanges, type RemoteChangedFile } from '../../shared/remote-agent-changes';
import { FileList, type DiffResult } from '../features/agents/details/ChangesCard';
import { createReviewGit } from '../features/agents/review/review-git';
import { tel } from '../telemetry';
import { panelButton } from './agentPanelStyles';
import { DEFAULT_PANEL, panelScopeKey, useAgentPanelStore, type AgentPanelScope } from './agentPanelStore';
import { panelTargetCurrent, usePanelTarget } from './agentPanelChatBridge';

interface ChangesRead {
  key: string;
  files: (ChangedFile | RemoteChangedFile)[];
  note?: string;
  turnId?: string;
  remote?: RemoteAgentChanges;
}

/** Reuses the same status backend, file rows and diff cards as the Git review. */
export function AgentPanelChangesSurface({ scope }: { scope: AgentPanelScope }) {
  const target = usePanelTarget(scope);
  const key = panelScopeKey(scope);
  const panel = useAgentPanelStore(s => s.panels[key] ?? DEFAULT_PANEL);
  const changesScope = panel.changesScope ?? 'uncommitted';
  const [refresh, setRefresh] = useState(0);
  const [offset, setOffset] = useState(0);
  const [read, setRead] = useState<ChangesRead | null>(null);
  const [error, setError] = useState<{ key: string; message: string } | null>(null);
  const visible = panel.open && panel.surface === 'changes';
  const revision = panel.innerTabs.files?.tabs.reduce((total, tab) => total + (tab.revision ?? 0), 0) ?? 0;
  const git = useMemo(() => target ? createReviewGit(target.root, target.projectId, target.agentId, { diffPathScope: 'cwd' }) : null,
    [key, target?.root, target?.satelliteId, target?.generation]);
  const readKey = JSON.stringify([key, target?.root, target?.generation, changesScope, offset]);

  useEffect(() => { setOffset(0); }, [changesScope]);

  useEffect(() => {
    if (!visible || !target || !git) return;
    let active = true;
    const load = async (): Promise<ChangesRead> => {
      if (!panelTargetCurrent(target)) throw new Error('This host or worktree selection changed.');
      if (changesScope === 'branch') {
        const result = await git.branchChanges(undefined);
        return { key: readKey, files: result.files,
          note: !result.available ? 'This worktree is not a Git repository.' : result.noBase ? 'No main or master baseline is available for this branch.' : undefined };
      }
      if (changesScope === 'turn') {
        if (target.satelliteId) {
          const query = { scope: 'turn' as const, offset };
          const response = await window.clubhouse.annexClient.agentChanges(target.satelliteId, scope.agentId, query);
          if (response.status !== 'ok') return { key: readKey, files: [], note: 'Last turn changes are unavailable from this host. Reconnect or update the host, or choose Uncommitted or Branch.' };
          if (!isRemoteAgentChanges(response.value, scope.agentId, query)) throw new Error('The host returned changes for a different selection.');
          const value = response.value;
          return { key: readKey, files: value.files, remote: value,
            note: value.state === 'no-checkpoint' ? 'No last-turn baseline has been recorded yet. Choose Uncommitted or Branch.'
              : value.state !== 'ok' ? 'Last turn changes are unavailable for this agent worktree.'
                : [value.shared ? 'This turn includes edits from another agent sharing the worktree.' : '',
                  value.live ? 'Compared with the current worktree from the recorded turn baseline.' : '',
                  value.uncompared || value.skippedOmitted || value.skippedLarge.length || value.skippedRepos.length ? 'Some paths could not be compared by the host; this list is partial.' : ''].filter(Boolean).join(' ') || undefined };
        }
        const turns = await window.clubhouse.chat.listCheckpoints(scope.agentId);
        const turn = turns.reduce<typeof turns[number] | undefined>((latest, item) => !latest || item.startedAt > latest.startedAt ? item : latest, undefined);
        if (!turn?.start) return { key: readKey, files: [], note: 'No last-turn baseline has been recorded yet. Choose Uncommitted or Branch.' };
        if (!panelTargetCurrent(target)) throw new Error('This worktree selection changed.');
        const result = await window.clubhouse.chat.getChanges(scope.agentId, { turnId: turn.turnId });
        return { key: readKey, files: result.files, turnId: turn.turnId,
          note: !result.available ? 'The recorded last-turn baseline is unavailable.' : turn.shared ? 'This turn includes edits from another agent sharing the worktree.'
            : result.skippedLarge?.length || result.skippedRepos?.length ? 'Some large files or nested repositories could not be checkpointed; this list is partial.' : undefined };
      }
      const info: GitInfo = await git.info();
      if (info.statusError) throw new Error('Could not read Git status. Refresh to try again.');
      if (!info.hasGit) return { key: readKey, files: [], note: 'This worktree is not a Git repository.' };
      const statuses = new Map(info.status.map(file => [file.path, file]));
      return { key: readKey, files: [...statuses.values()].map((file): RemoteChangedFile => ({ path: file.path,
        status: file.status.includes('D') ? 'deleted' : file.status.includes('A') || file.status === '??' ? 'added'
          : file.status.includes('R') ? 'renamed' : 'modified', additions: 0, deletions: 0, binary: false,
        fileKey: file.path, countsKnown: false, evidence: 'unreadable' as const })),
        note: 'Uncommitted files, including staged and unstaged edits. Line totals are not calculated in this scope.' };
    };
    void load().then(result => { if (active && panelTargetCurrent(target)) {
      setRead(previous => JSON.stringify(previous) === JSON.stringify(result) ? previous : result); setError(null);
    } })
      .catch(reason => {
        tel.exception(reason, { handled: true });
        if (active) setError({ key: readKey, message: reason instanceof Error ? reason.message : 'Could not read changes.' });
      });
    return () => { active = false; };
  }, [git, visible, readKey, revision, refresh]);

  useEffect(() => {
    if (!visible) return;
    const current = useAgentPanelStore.getState().panels[key];
    if (current?.changed.changes) useAgentPanelStore.getState().update(scope, { changed: { ...current.changed, changes: false } });
    const timer = setInterval(() => { if (!document.hidden) setRefresh(value => value + 1); }, 3000);
    return () => clearInterval(timer);
  }, [key, visible, revision]);

  const current = read?.key === readKey ? read : null;
  const loadDiff = useCallback(async (path: string): Promise<DiffResult> => {
    if (!git || !target || !current || !panelTargetCurrent(target)) return { unavailable: 'This worktree selection changed.' };
    if (changesScope === 'turn') {
      if (target.satelliteId) {
        const response = await window.clubhouse.annexClient.agentChanges(target.satelliteId, scope.agentId, { scope: 'turn', fileKey: path });
        if (!panelTargetCurrent(target) || response.status !== 'ok' || response.value.agentId !== scope.agentId || response.value.scope !== 'turn'
          || response.value.turnId !== current.remote?.turnId || response.value.patch?.fileKey !== path) return { unavailable: 'This turn comparison changed. Refresh changes.' };
        const patch = response.value.patch;
        return patch.state === 'text' && patch.text ? { type: 'diff', path: current.files.find(file => 'fileKey' in file && file.fileKey === path)?.path ?? '', unifiedDiff: patch.text,
          notice: patch.redacted ? 'Sensitive values were redacted; line positions may differ.' : undefined }
          : { unavailable: `The host did not provide a text diff (${patch.state}).` };
      }
      if (!current.turnId) return { unavailable: 'No last-turn baseline is recorded.' };
      const result = await window.clubhouse.chat.getChanges(scope.agentId, { turnId: current.turnId }, path);
      return result.patch ? { type: 'diff', path, unifiedDiff: result.patch } : { unavailable: 'No text diff is available for this path.' };
    }
    if (changesScope === 'branch') {
      const result = await git.branchFilePatch(path, undefined);
      if (result.tooLarge) return 'tooLarge';
      if (result.link !== undefined) return { link: result.link };
      return result.patch ? { type: 'diff', path, unifiedDiff: result.patch } : result.newText !== undefined ? { type: 'diff', path, newText: result.newText }
        : { unavailable: 'No text diff is available for this path.' };
    }
    const diff = await git.diff(path, false, 'HEAD');
    return diff ? { type: 'diff', path, oldText: diff.original, newText: diff.modified } : { unavailable: 'No text diff is available for this path.' };
  }, [git, target, current, changesScope, scope.agentId, revision, refresh]);

  if (!target) return <p role="status" className="p-3 text-xs text-ctp-subtext0">This agent worktree is unavailable. Reconnect to its host or select the agent again.</p>;
  return <div className="h-full min-h-0 flex flex-col text-xs">
    <div className="flex items-center justify-end px-2 py-1 border-b border-surface-0">
      <button type="button" className={panelButton} onClick={() => setRefresh(value => value + 1)}>Refresh changes</button>
    </div>
    <div className="flex-1 min-h-0 overflow-auto py-1">
      {error?.key === readKey ? <p role="alert" className="p-3 text-ctp-red">{error.message}</p> : !current ? <p role="status" className="p-3 text-ctp-subtext0">Loading changes…</p> : <>
        {current.note && <p role="status" className="px-3 py-2 text-ctp-subtext0">{current.note}</p>}
        {current.files.length ? <div className="px-2"><FileList key={`${key}:${changesScope}:${offset}`} files={current.files} loadDiff={loadDiff} /></div>
          : !current.note && <p className="p-4 text-center text-ctp-subtext0">No changes in this scope.</p>}
        {current.remote && <div className="flex gap-2 p-2">
          {offset > 0 && <button type="button" className={panelButton} onClick={() => setOffset(0)}>First changes</button>}
          {current.remote.nextOffset !== null && <button type="button" className={panelButton} onClick={() => setOffset(current.remote!.nextOffset!)}>More changes</button>}
        </div>}
      </>}
    </div>
  </div>;
}
