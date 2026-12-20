import { useMemo } from 'react';
import { usePopouts } from '../hooks/usePopouts';
import { useAgentSettingsTarget } from '../features/agents/agentSettingsPages';
import { useAgentStore } from '../stores/agentStore';
import { useProjectStore } from '../stores/projectStore';
import { useRemoteProjectStore, parseNamespacedId } from '../stores/remoteProjectStore';
import { useAnnexClientStore } from '../stores/annexClientStore';
import { useUIStore } from '../stores/uiStore';
import { useQuickAgentStore } from '../stores/quickAgentStore';
import { useWelcomeTourStore } from '../features/welcome-tour/welcomeTourStore';
import { useChromeStore } from './chromeStore';
import type { AgentPanelScope } from './agentPanelStore';

/** Main-window durable agents only. Routing IDs are never used as host identity. */
export function useAgentPanelScope(): AgentPanelScope | null {
  const projectId = useProjectStore(s => s.activeProjectId);
  const agentId = useAgentStore(s => s.activeAgentId);
  const agent = useAgentStore(s => agentId ? s.agents[agentId] : undefined);
  const remoteAgent = useRemoteProjectStore(s => agentId ? s.remoteAgents[agentId] : undefined);
  const satellites = useAnnexClientStore(s => s.satellites);
  const tab = useUIStore(s => s.explorerTab);
  const agentSettings = useAgentSettingsTarget(tab);
  const dispatcher = useUIStore(s => s.dispatcherOpen);
  const projectScope = useChromeStore(s => s.projectScopeId);
  const newAgent = useChromeStore(s => s.newAgent);
  const tour = useWelcomeTourStore(s => s.open);
  const completed = useQuickAgentStore(s => s.selectedCompletedId);
  const { findAgentPopout } = usePopouts();
  const poppedOut = !!agentId && !!findAgentPopout(agentId);
  return useMemo(() => {
    const selected = remoteAgent ?? agent;
    if (tab !== 'agents' || agentSettings || dispatcher || newAgent || tour || completed || poppedOut || !projectId || !agentId
      || projectScope === projectId || selected?.projectId !== projectId || selected.kind !== 'durable') return null;
    const remote = parseNamespacedId(projectId);
    const remoteId = parseNamespacedId(agentId);
    if (!!remote !== !!remoteId || (remote && remote.satelliteId !== remoteId?.satelliteId)) return null;
    const hostId = remote ? satellites.find(s => s.id === remote.satelliteId)?.fingerprint : 'local';
    // Local is this renderer profile. Paired hosts use the pinned fingerprint, never a routing ID or path.
    if (remote && !hostId) return null;
    return { hostId: remote ? `remote:${hostId!.toLowerCase()}` : 'local', projectId: remote?.agentId ?? projectId, agentId: remoteId?.agentId ?? agentId };
  }, [projectId, agentId, agent, remoteAgent, satellites, tab, agentSettings, dispatcher, projectScope, newAgent, tour, completed, poppedOut]);
}
