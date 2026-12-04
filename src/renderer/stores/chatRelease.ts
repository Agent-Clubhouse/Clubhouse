/**
 * Releases chat state this window no longer needs (#4463). The chat store
 * folds every chat agent's events; without this, an agent's whole transcript
 * stays in memory for the life of the window.
 *
 * - An agent that is deleted, whose project is closed, or whose host is
 *   removed loses its entry (`reset`).
 * - An agent no view shows, outside the most recently viewed few, keeps its
 *   session (status, pending requests, usage) and drops its transcript items.
 *   The next view reads them again from main, which holds the transcript.
 *
 * Nothing here touches a transcript on disk.
 */
import { useAgentStore } from './agentStore';
import { useProjectStore } from './projectStore';
import { useRemoteProjectStore } from './remoteProjectStore';
import { setChatItemRelease, useChatStore } from './chatStore';

/** Reset the chat entries of agents that left the stores. */
function forget(agentIds: Iterable<string>): void {
  const { agents, reset } = useChatStore.getState();
  for (const id of agentIds) if (agents[id]) reset(id);
}

/** Turn on releasing for this window. Returns the off switch. */
export function initChatRelease(): () => void {
  setChatItemRelease(true);

  let localAgents = useAgentStore.getState().agents;
  const offAgents = useAgentStore.subscribe((s) => {
    if (s.agents === localAgents) return;
    const before = localAgents;
    localAgents = s.agents;
    forget(Object.keys(before).filter((id) => !(id in s.agents)));
  });

  // Closing a project leaves its agents in the agent store; their chats go with the project.
  let projects = useProjectStore.getState().projects;
  const offProjects = useProjectStore.subscribe((s) => {
    if (s.projects === projects) return;
    const open = new Set(s.projects.map((p) => p.id));
    const closed = new Set(projects.map((p) => p.id).filter((id) => !open.has(id)));
    projects = s.projects;
    if (closed.size === 0) return;
    forget(Object.values(useAgentStore.getState().agents).filter((a) => closed.has(a.projectId)).map((a) => a.id));
  });

  // A remote host's agents leave this store when the host is removed (or the agent is deleted there), not on disconnect.
  let remoteAgents = useRemoteProjectStore.getState().remoteAgents;
  const offRemote = useRemoteProjectStore.subscribe((s) => {
    if (s.remoteAgents === remoteAgents) return;
    const before = remoteAgents;
    remoteAgents = s.remoteAgents;
    forget(Object.keys(before).filter((id) => !(id in s.remoteAgents)));
  });

  return () => {
    offAgents();
    offProjects();
    offRemote();
    setChatItemRelease(false);
  };
}
