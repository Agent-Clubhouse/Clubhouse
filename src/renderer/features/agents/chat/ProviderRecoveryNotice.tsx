import type { Agent } from '../../../../shared/types';
import { isProviderRecovery, providerRecoveryMessage } from '../../../../shared/provider-recovery';
import { parseNamespacedId, isRemoteProjectId, useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { useAgentStore } from '../../../stores/agentStore';

/** Selects the existing human terminal control; it sends no login command or approval. */
export function ProviderRecoveryNotice({ agent, onOpenTerminal, isSelectionCurrent }: { agent: Agent; onOpenTerminal?: () => void; isSelectionCurrent?: () => boolean }) {
  const remote = isRemoteProjectId(agent.projectId);
  const address = remote ? parseNamespacedId(agent.id) : null;
  const project = remote ? parseNamespacedId(agent.projectId) : null;
  const host = useAnnexClientStore((s) => s.satellites.find((h) => h.id === address?.satelliteId));
  const current = useRemoteProjectStore((s) => s.remoteAgents[agent.id]);
  const recovery = agent.providerRecovery;
  if (!isProviderRecovery(recovery) || remote && (!address || !project || address.satelliteId !== project.satelliteId)) return null;
  const connected = !remote || host?.state === 'connected';
  const available = connected && agent.status === 'running' && agent.executionMode === 'pty' && recovery.state === 'terminal_ready';
  const open = () => {
    if (remote) {
      const active = useAgentStore.getState().activeAgentId;
      const selected = useRemoteProjectStore.getState().remoteAgents[agent.id];
      const live = useAnnexClientStore.getState().satellites.find((h) => h.id === address!.satelliteId);
      if ((isSelectionCurrent ? !isSelectionCurrent() : active !== agent.id) || live?.state !== 'connected' || selected?.projectId !== agent.projectId
        || selected.providerRecovery?.attemptId !== recovery.attemptId || selected.providerRecovery?.state !== 'terminal_ready'
        || selected.executionMode !== 'pty' || selected.status !== 'running') return;
    }
    onOpenTerminal?.();
  };
  const stale = !!isSelectionCurrent && !isSelectionCurrent() || remote && (current?.projectId !== agent.projectId || current.providerRecovery?.attemptId !== recovery.attemptId || current.providerRecovery?.state !== recovery.state);
  return <div role="status" data-testid="provider-recovery" className="px-3 py-2 border-b border-surface-0 text-xs text-ctp-subtext0">
    <p>{providerRecoveryMessage(recovery, remote ? host?.alias || 'the selected host' : 'this computer')}</p>
    {(!connected || stale) && <p>{!connected ? 'Host disconnected. This is its last reported status; terminal availability cannot be confirmed.' : 'This launch status is stale. Select the current agent again.'}</p>}
    {recovery.state === 'terminal_ready' && onOpenTerminal && <button type="button" disabled={!available || stale} onClick={open} className="text-ctp-accent disabled:opacity-50">Open provider terminal</button>}
  </div>;
}
