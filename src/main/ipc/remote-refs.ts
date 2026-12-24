import { addressFromNamespacedId } from '../../shared/agent-address';
import { isSafeRemoteConfigId } from '../../shared/remote-durable-config';

/** Whether a renderer id names something on another computer (`remote||machine||id`), well formed or not. */
const isRemoteRef = (ref: string) => ref.startsWith('remote||');

/** The computer and id a remote reference names. Malformed ones are refused, never read locally. */
function remotePart(ref: string, isId: (id: string) => boolean, refusal: string): { machine: string; id: string } {
  const address = addressFromNamespacedId(ref);
  if (!address?.machine || address.machine.length > 256 || !isId(address.agentId)) throw new Error(refusal);
  return { machine: address.machine, id: address.agentId };
}

/** A remote agent's run or chat, or null for a local one. */
export function remoteRunTarget(agentId: string, refusal = 'Invalid remote run'): { machine: string; agentId: string } | null {
  if (!isRemoteRef(agentId)) return null;
  const { machine, id } = remotePart(agentId, (value) => !!value && value.length <= 256, refusal);
  return { machine, agentId: id };
}

/** A remote project, or null for a local one. */
export function remoteProjectRef(projectRef: string): { machine: string; projectId: string } | null {
  if (!isRemoteRef(projectRef)) return null;
  const { machine, id } = remotePart(projectRef, isSafeRemoteConfigId, 'Invalid remote project');
  return { machine, projectId: id };
}

/** A remote durable agent, or null when the project and the agent (and the worktree, when given) are all local. */
export function remoteDurableTarget(projectRef: string, agentId: string, worktree = ''): { machine: string; projectId: string; agentId: string } | null {
  if (![projectRef, agentId, worktree].some(isRemoteRef)) return null;
  const refusal = 'Invalid remote agent';
  const project = remotePart(projectRef, isSafeRemoteConfigId, refusal);
  const agent = remotePart(agentId, isSafeRemoteConfigId, refusal);
  if (project.machine !== agent.machine) throw new Error(refusal);
  if (isRemoteRef(worktree) && addressFromNamespacedId(worktree)?.machine !== project.machine) throw new Error(refusal);
  return { machine: project.machine, projectId: project.id, agentId: agent.id };
}
