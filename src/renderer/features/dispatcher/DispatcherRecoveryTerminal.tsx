import { useEffect, useRef } from 'react';
import type { Agent } from '../../../shared/types';
import { isRecoveryTerminal } from '../../../shared/provider-recovery';
import { AgentTerminal, FOCUS_ACTIVE_TERMINAL_EVENT } from '../agents/AgentTerminal';
import { ProviderRecoveryNotice } from '../agents/chat/ProviderRecoveryNotice';
import { parseNamespacedId, useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';

/** Uses the existing authorized terminal surface, never a login command or a new shell. */
export function DispatcherRecoveryTerminal({ agent, isSelectionCurrent }: { agent: Agent; isSelectionCurrent: () => boolean }) {
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const address = parseNamespacedId(agent.id), project = parseNamespacedId(agent.projectId);
  const current = useRemoteProjectStore((s) => s.remoteAgents[agent.id]);
  const connected = useAnnexClientStore((s) => s.satellites.find((h) => h.id === address?.satelliteId)?.state === 'connected');
  const selectionCurrent = () => alive.current && isSelectionCurrent();
  const ready = connected && address && project && address.satelliteId === project.satelliteId && selectionCurrent()
    && isRecoveryTerminal(agent) && current?.projectId === agent.projectId && isRecoveryTerminal(current)
    && current.providerRecovery?.attemptId === agent.providerRecovery?.attemptId;
  return <div className="h-full flex flex-col" data-testid="dispatcher-recovery-terminal">
    <ProviderRecoveryNotice agent={agent} isSelectionCurrent={selectionCurrent} onOpenTerminal={() => {
      if (selectionCurrent()) window.dispatchEvent(new Event(FOCUS_ACTIVE_TERMINAL_EVENT));
    }} />
    {ready && <div className="flex-1 min-h-0"><AgentTerminal key={`${agent.id}:${agent.providerRecovery!.attemptId}`} agentId={agent.id} focused /></div>}
  </div>;
}
