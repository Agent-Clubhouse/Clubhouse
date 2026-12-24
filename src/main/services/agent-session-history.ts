/** The sessions an agent's record remembers, and the ones it must not resume. */
import { OrchestratorId, SessionInfo } from '../../shared/types';
import { getDurableConfig } from './agent-config-queries';
import { readAgentsEntry, writeAgents } from './agent-config-store';

/** How many quarantined session ids an agent keeps. Older ones are long gone from its resume id. */
const MAX_QUARANTINED_SESSIONS = 20;

/**
 * Stop resuming a native session that fails every turn (#3240): it joins the
 * agent's quarantined ids, and stops being its resume id when it is one. The
 * session history entry stays, so it is still listed under Sessions. Returns
 * whether the resume id was cleared.
 */
export async function quarantineSession(projectPath: string, agentId: string, sessionId: string): Promise<boolean> {
  await getDurableConfig(projectPath, agentId, { forLaunch: true });
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return false;
  const kept = (agent.quarantinedSessionIds ?? []).filter((id) => id !== sessionId);
  agent.quarantinedSessionIds = [...kept, sessionId].slice(-MAX_QUARANTINED_SESSIONS);
  const cleared = agent.lastSessionId === sessionId;
  if (cleared) delete agent.lastSessionId;
  await writeAgents(projectPath, agents);
  return cleared;
}

/** Maximum number of sessions to keep in history per agent */
const MAX_SESSION_HISTORY = 50;

const mostRecentFirst = (a: SessionInfo, b: SessionInfo) => new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime();

/** Add or update a session entry in the agent's session history */
export async function addSessionEntry(projectPath: string, agentId: string, entry: SessionInfo, beforeCommit?: () => void): Promise<void> {
  await getDurableConfig(projectPath, agentId, { forLaunch: true });
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return;

  beforeCommit?.();

  agent.sessionHistory ??= [];

  // Update existing entry or add new one
  const idx = agent.sessionHistory.findIndex((s) => s.sessionId === entry.sessionId);
  if (idx >= 0) {
    // Preserve existing friendly name if the new entry doesn't have one
    agent.sessionHistory[idx] = { ...entry, friendlyName: entry.friendlyName || agent.sessionHistory[idx].friendlyName };
  } else {
    agent.sessionHistory.push(entry);
  }

  // Trim to max size (keep most recent)
  if (agent.sessionHistory.length > MAX_SESSION_HISTORY) {
    agent.sessionHistory = agent.sessionHistory.sort(mostRecentFirst).slice(0, MAX_SESSION_HISTORY);
  }

  // Preserve late history, but never restore an old provider's resume pointer
  // after a saved provider change, or a quarantined session's (#3240).
  const quarantined = agent.quarantinedSessionIds?.includes(entry.sessionId) ?? false;
  if (!quarantined && (!entry.orchestrator || !agent.orchestrator || entry.orchestrator === agent.orchestrator)) {
    agent.lastSessionId = entry.sessionId;
  }

  await writeAgents(projectPath, agents);
}

/**
 * Record that a session is active now: add it to the agent's session history
 * (started now) if it isn't there, otherwise move its lastActiveAt, keeping
 * when it started and its friendly name. Also sets lastSessionId. Chat runs
 * call this when the CLI reports its native session id and when the session
 * ends, so chat sessions reach the Sessions picker the way terminal runs do.
 */
export async function touchSessionEntry(projectPath: string, agentId: string, sessionId: string, orchestrator: OrchestratorId, at: string = new Date().toISOString()): Promise<void> {
  await getDurableConfig(projectPath, agentId, { forLaunch: true });
  const { agentsById } = await readAgentsEntry(projectPath);
  const existing = agentsById.get(agentId)?.sessionHistory?.find((s) => s.sessionId === sessionId);
  await addSessionEntry(projectPath, agentId, {
    sessionId,
    startedAt: existing?.startedAt ?? at,
    lastActiveAt: at,
    orchestrator,
    ...(existing?.friendlyName && { friendlyName: existing.friendlyName }),
  });
}

/** Set or clear the friendly name for a session */
export async function updateSessionName(projectPath: string, agentId: string, sessionId: string, friendlyName: string | null): Promise<void> {
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent?.sessionHistory) return;

  const session = agent.sessionHistory.find((s) => s.sessionId === sessionId);
  if (!session) return;

  if (friendlyName) session.friendlyName = friendlyName;
  else delete session.friendlyName;

  await writeAgents(projectPath, agents);
}

/** Get session history for an agent */
export async function getSessionHistory(projectPath: string, agentId: string): Promise<SessionInfo[]> {
  const agent = await getDurableConfig(projectPath, agentId);
  if (!agent?.sessionHistory) return [];
  return [...agent.sessionHistory].sort(mostRecentFirst);
}
