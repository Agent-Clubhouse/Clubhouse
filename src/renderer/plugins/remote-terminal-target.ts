import { parseNamespacedId, useRemoteProjectStore } from '../stores/remoteProjectStore';
import { useAgentStore } from '../stores/agentStore';
import { useAnnexClientStore } from '../stores/annexClientStore';
export { isRemoteProjectId } from '../stores/remoteProjectStore';

export function parseRemoteTerminalProject(projectId: string | undefined): { satelliteId: string; origProjectId: string } | null {
  if (!projectId) return null;
  const parsed = parseNamespacedId(projectId);
  if (!parsed || !parsed.satelliteId || !parsed.agentId || parsed.agentId.includes('||')) return null;
  return { satelliteId: parsed.satelliteId, origProjectId: parsed.agentId };
}

/** An original host ID only when both namespaced identities belong to this project. */
export function remoteTerminalAgentId(projectId: string, agent: { id: string; projectId?: string } | undefined): string | undefined {
  const project = parseNamespacedId(projectId);
  const target = agent && parseNamespacedId(agent.id);
  return project && target && agent?.projectId === projectId && target.satelliteId === project.satelliteId
    ? target.agentId : undefined;
}

/** First-party bridge for a remote terminal's selection and event-stream lifetime. */
export function useRemoteTerminalState(projectId: string, activeAgentId?: string) {
  const host = parseNamespacedId(projectId)?.satelliteId;
  const selectedId = useAgentStore(s => s.activeAgentId);
  const selectedAgent = useRemoteProjectStore(s => selectedId ? s.remoteAgents[selectedId] : undefined);
  const activeAgent = useRemoteProjectStore(s => activeAgentId ? s.remoteAgents[activeAgentId] : undefined);
  const connectionState = useAnnexClientStore(s => s.satellites.find(sat => sat.id === host)?.state);
  const connectionGeneration = useAnnexClientStore(s => s.satellites.find(sat => sat.id === host)?.connectionGeneration);
  return { selectedAgent, activeAgent, connectionState, connectionGeneration };
}
