/**
 * Which sealed artifacts the Dispatcher's chat may list and open: its own, and
 * those published by local durable agents connected to it. Nothing here grants
 * file access, publishing or saved data; the manager keeps those owner-only.
 *
 * Connection is resolved on every read, from the same policy as Settings ›
 * Dispatcher, so disconnecting an agent hides its artifacts at once. A project
 * that can't be read, an agent that is gone and a helper all count as unconnected.
 */
import { sortArtifactsByRecent } from '../../../shared/agent-artifact-ordering';
import type { AgentArtifactMetadata } from '../../../shared/agent-artifact-types';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import { sanitizeEmbeddedPaths } from '../annex-config-format';
import { listConnectableAgents } from '../dispatcher/dispatcher-connected-agents';
import { isDispatcherEnabled } from '../dispatcher/dispatcher-settings';
import * as projectStore from '../project-store';
import type { AgentArtifactManager } from './manager';

/** Connected agents of these projects, by agent id. Descriptions aren't needed, so no card is read. */
async function connectedOwners(projectIds: ReadonlySet<string>) {
  const agents = await listConnectableAgents({
    listProjects: async () => (await projectStore.list()).filter(project => projectIds.has(project.id)),
    purposeOf: async () => undefined,
  });
  return new Map(agents.filter(agent => agent.connected).map(agent => [agent.agentId, agent]));
}

/** The chat's own artifacts and connected agents' published ones, most recently edited first. */
export async function listDispatcherArtifacts(manager: Pick<AgentArtifactManager, 'list' | 'published'>, chatId: string | null): Promise<AgentArtifactMetadata[]> {
  const isOwn = (row: { agentId: string }) => row.agentId === chatId;
  const foreignProjects = () => new Set(manager.published().map(({ identity }) => identity)
    .filter(identity => !isOwn(identity) && identity.projectId !== DISPATCHER_PROJECT_ID).map(identity => identity.projectId));
  const projects = isDispatcherEnabled() ? foreignProjects() : new Set<string>();
  const owners = projects.size ? await connectedOwners(projects) : undefined;
  // Read after the wait, so an artifact deleted or cleared meanwhile isn't listed.
  // published() leaves out ambiguous ids, other hosts' files and artifacts being cleared.
  const published = new Map(owners && isDispatcherEnabled() ? manager.published().map(row => [row.identity.artifactId, row]) : []);
  return sortArtifactsByRecent(manager.list().flatMap((row): AgentArtifactMetadata[] => {
    if (isOwn(row)) return [row];
    const sealed = published.get(row.artifactId), owner = owners?.get(row.agentId);
    if (!sealed || !owner || sealed.identity.agentId !== row.agentId || sealed.identity.projectId !== row.projectId
      || owner.projectId !== row.projectId) return [];
    return [{ ...row, title: sealed.summary.title, shared: true, ownerName: owner.name, projectName: owner.projectName }];
  }));
}

export interface SealedArtifactRef { artifactId: string; version: number; title: string; ownerAgentId: string; ownerName?: string }

/** One published version the chat may open. Missing, unconnected and foreign ids all give undefined. */
export async function findDispatcherArtifact(manager: AgentArtifactManager, chatId: string, artifactId: string, version?: number): Promise<SealedArtifactRef | undefined> {
  const matches = (await listDispatcherArtifacts(manager, chatId)).filter(row => row.artifactId === artifactId);
  if (matches.length !== 1) return undefined;
  const [row] = matches;
  const sealed = manager.snapshots.versions(row).find(item => item.version === (version ?? row.latestVersion));
  return sealed && { artifactId, version: sealed.version, title: sanitizeEmbeddedPaths(sealed.title), ownerAgentId: row.agentId,
    ...(row.ownerName !== undefined && { ownerName: row.ownerName }) };
}
