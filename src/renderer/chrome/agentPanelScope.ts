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
import { DISPATCHER_PANEL_SURFACES, type AgentPanelScope } from './agentPanelStore';
import { useDispatcherStore } from '../features/dispatcher/dispatcherStore';

/** Main-window durable agents and Dispatcher Chat. Routing IDs are never used as host identity. */
export function useAgentPanelScope(): AgentPanelScope | null {
  const projectId = useProjectStore(s => s.activeProjectId);
  const agentId = useAgentStore(s => s.activeAgentId);
  const agent = useAgentStore(s => agentId ? s.agents[agentId] : undefined);
  const remoteAgent = useRemoteProjectStore(s => agentId ? s.remoteAgents[agentId] : undefined);
  const satellites = useAnnexClientStore(s => s.satellites);
  const tab = useUIStore(s => s.explorerTab);
  const agentSettings = useAgentSettingsTarget(tab);
  const dispatcher = useUIStore(s => s.dispatcherOpen);
  const dispatcherChatId = useDispatcherStore(s => s.project ? s.state?.chatAgentId : null);
  const dispatcherProject = useDispatcherStore(s => s.project);
  const projectScope = useChromeStore(s => s.projectScopeId);
  const newAgent = useChromeStore(s => s.newAgent);
  const tour = useWelcomeTourStore(s => s.open);
  const completed = useQuickAgentStore(s => s.selectedCompletedId);
  const { findAgentPopout } = usePopouts();
  const poppedOut = !!agentId && !!findAgentPopout(agentId);
  return useMemo(() => {
    if (tab !== 'agents' || newAgent || tour) return null;
    // Dispatcher Chat is local and owns a synthetic project, independent of the selected project/agent.
    if (dispatcher) return dispatcherChatId && dispatcherProject
      ? { hostId: 'local', projectId: dispatcherProject.id, agentId: dispatcherChatId, allowedSurfaces: DISPATCHER_PANEL_SURFACES } : null;
    const selected = remoteAgent ?? agent;
    if (agentSettings || completed || poppedOut || !projectId || !agentId
      || projectScope === projectId || selected?.projectId !== projectId || selected.kind !== 'durable') return null;
    const remote = parseNamespacedId(projectId);
    const remoteId = parseNamespacedId(agentId);
    if (!!remote !== !!remoteId || (remote && remote.satelliteId !== remoteId?.satelliteId)) return null;
    const hostId = remote ? satellites.find(s => s.id === remote.satelliteId)?.fingerprint : 'local';
    // Local is this renderer profile. Paired hosts use the pinned fingerprint, never a routing ID or path.
    if (remote && !hostId) return null;
    return { hostId: remote ? `remote:${hostId!.toLowerCase()}` : 'local', projectId: remote?.agentId ?? projectId, agentId: remoteId?.agentId ?? agentId };
  }, [projectId, agentId, agent, remoteAgent, satellites, tab, agentSettings, dispatcher, dispatcherChatId, dispatcherProject, projectScope, newAgent, tour, completed, poppedOut]);
}
