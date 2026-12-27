import { useEffect, useState } from 'react';
import { readThen } from '../../hooks/useRead';
import { useBusy } from '../../hooks/useSaving';
import { textRole } from '../../components/typography';
import { ConfirmDestructiveAction } from '../../components/ConfirmDestructiveAction';
import { useAgentStore } from '../../stores/agentStore';
import { isRemoteProjectId, parseNamespacedId } from '../../stores/remoteProjectStore';

/** Passive reads may show backup records, but only this deliberate action restores them. */
export function AgentConfigRecoveryNotice({ projectId, projectPath }: { projectId: string; projectPath: string }) {
  const [info, setInfo] = useState<{ backupAgents: unknown[]; recoveryRequired?: boolean } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const { busy, error, setError, run } = useBusy();
  const remote = isRemoteProjectId(projectId);
  const remoteParts = remote ? parseNamespacedId(projectId) : null;
  const remoteValid = !!(remoteParts?.satelliteId && remoteParts.agentId);
  useEffect(() => {
    setInfo(null); setError(null);
    if (remote) {
      if (!remoteValid || !remoteParts || typeof window.clubhouse.annexClient?.agentBackupInfo !== 'function') return;
      // Passive remote check: the host may be offline or older without this route.
      return readThen(() => window.clubhouse.annexClient.agentBackupInfo(remoteParts.satelliteId, remoteParts.agentId), (value) => { if (value) setInfo(value); });
    }
    return readThen(() => window.clubhouse.agent.getBackupInfo(projectPath), setInfo,
      () => setError('Cannot verify saved agent settings. Repair .clubhouse/agents.json before starting an agent.'));
  }, [projectId, projectPath, remote, remoteValid, remoteParts?.satelliteId, remoteParts?.agentId]);
  if ((remote && !remoteValid) || (!info?.recoveryRequired && !error)) return null;
  const restore = async () => {
    setConfirm(false);
    await run(async () => {
      if (remote) {
        if (!remoteParts?.satelliteId || !remoteParts.agentId) return;
        await window.clubhouse.annexClient.agentRestoreFromBackup(remoteParts.satelliteId, remoteParts.agentId);
        setInfo(null);
      } else {
        await window.clubhouse.agent.restoreFromBackup(projectPath);
        setInfo(null);
        await useAgentStore.getState().loadDurableAgents(projectId, projectPath);
      }
    });
  };
  return <div role="alert" className={`m-3 p-3 rounded border border-ctp-yellow/40 ${textRole.compact} text-ctp-yellow`} data-testid="agent-config-recovery">
    <p>Can’t verify saved agent settings. The available records are shown without changing the saved file. Restore the saved backup before starting an agent, or repair .clubhouse/agents.json.</p>
    {info && info.backupAgents.length > 0 && <button type="button" className="mt-2 underline cursor-pointer" disabled={busy} onClick={() => setConfirm(true)}>Restore saved backup</button>}
    {info && info.backupAgents.length === 0 && <p>No valid backup is available.</p>}
    {error && <p>{error}</p>}
    <ConfirmDestructiveAction open={confirm} title="Restore saved backup?" description="Replace this project’s unreadable agent settings with the saved backup. The backup may contain older Access, sandbox, approval and connection settings. Review those settings before waking an agent." confirmLabel="Restore saved backup" onCancel={() => setConfirm(false)} onConfirm={() => { void restore(); }} />
  </div>;
}
