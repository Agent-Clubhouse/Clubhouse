import { parseNamespacedId } from '../stores/remoteProjectStore';

/** An original host ID only when both namespaced identities belong to this project. */
export function remoteTerminalAgentId(projectId: string, agent: { id: string; projectId?: string } | undefined): string | undefined {
  const project = parseNamespacedId(projectId);
  const target = agent && parseNamespacedId(agent.id);
  return project && target && agent?.projectId === projectId && target.satelliteId === project.satelliteId
    ? target.agentId : undefined;
}
