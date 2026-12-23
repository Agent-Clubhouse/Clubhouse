import { AgentDetailedStatus, AgentHookEvent } from '../../../shared/types';
import { terminalTailSummary } from '../../../shared/terminal-text';
import { AgentState, AgentStatusSlice, GetAgentState, SetAgentState } from './types';
import {
  omitRecordKey,
  omitRecordKeys,
  patchAgent,
  STALE_THRESHOLD_MS,
  COMPLETED_QUICK_AGENT_RETENTION_MS,
  MAX_COMPLETED_QUICK_AGENTS,
  protectedAgentIds,
  removeAgentsFromState,
} from './agentUtils';

/** What an agent is doing after a hook event. Null for a kind that says nothing about it. */
function detailedStatusFor(event: AgentHookEvent): Omit<AgentDetailedStatus, 'timestamp'> | null {
  switch (event.kind) {
    case 'pre_tool':
      return { state: 'working', message: event.toolVerb || 'Working', toolName: event.toolName };
    case 'tool_error':
      return { state: 'tool_error', message: `${event.toolName || 'Tool'} failed`, toolName: event.toolName };
    case 'permission_request':
      return { state: 'needs_permission', message: event.permissionReason || 'Needs permission', toolName: event.toolName };
    case 'post_tool':
    case 'permission_resolved':
      return { state: 'idle', message: 'Thinking' };
    case 'stop':
      return { state: 'idle', message: 'Idle' };
    case 'notification':
      return { state: 'idle', message: event.message || 'Notification' };
    default:
      return null;
  }
}

export function createStatusSlice(set: SetAgentState, get: GetAgentState): AgentStatusSlice {
  return {
    agentSpawnedAt: {},
    agentTerminalAt: {},
    agentDetailedStatus: {},
    agentLaunchFailure: {},

    noteAgentSleep: (id, info) => {
      set(patchAgent(id, { lastSleep: info }));
    },

    noteLaunchFailure: (id, reason) => {
      set((s) => ({ agentLaunchFailure: { ...s.agentLaunchFailure, [id]: reason } }));
    },

    updateAgentStatus: (id, status, exitCode, errorMessage, lastOutput?) => {
      set((s) => {
        const agent = s.agents[id];
        if (!agent) return s;

        let finalStatus = status;
        let resolvedErrorMessage = errorMessage;
        if (status === 'sleeping' && agent.kind === 'durable') {
          // If the agent exited within 3 seconds of spawning, treat as error (likely launch failure)
          const spawnedAt = s.agentSpawnedAt[id];
          // A Stop or sleep_agent during the start isn't a failed launch (#2127):
          // main sends that sleep reason just before the exit.
          const stopped = agent.lastSleep && (agent.lastSleep.reason === 'user' || agent.lastSleep.reason === 'agent')
            && !!spawnedAt && Date.parse(agent.lastSleep.at) >= spawnedAt;
          if (spawnedAt && Date.now() - spawnedAt < 3000 && !stopped) {
            finalStatus = 'error';
            if (!resolvedErrorMessage) {
              // Prefer the known reason (e.g. why chat fell back to the
              // terminal) over the terminal's last output (#2088).
              const cleanOutput = lastOutput ? terminalTailSummary(lastOutput) : '';
              resolvedErrorMessage = s.agentLaunchFailure[id]
                || cleanOutput
                || (exitCode != null && exitCode !== 0
                  ? `Agent process exited immediately (code ${exitCode})`
                  : 'Agent process exited immediately after launch');
            }
          }
        }

        let agentTerminalAt = s.agentTerminalAt;
        if (finalStatus !== 'sleeping' || agent.kind !== 'quick') {
          agentTerminalAt = omitRecordKey(agentTerminalAt, id);
        } else if (!(id in agentTerminalAt)) {
          agentTerminalAt = { ...agentTerminalAt, [id]: Date.now() };
        }

        return {
          agents: {
            ...s.agents,
            [id]: {
              ...agent,
              status: finalStatus,
              exitCode,
              errorMessage: finalStatus === 'error' ? resolvedErrorMessage : undefined,
              // Awake again: the last sleep's reason is about the previous run.
              lastSleep: finalStatus === 'running' || finalStatus === 'waking' ? undefined : agent.lastSleep,
            },
          },
          agentTerminalAt,
          // Clear detailed status when agent stops
          agentDetailedStatus: finalStatus !== 'running' ? omitRecordKey(s.agentDetailedStatus, id) : s.agentDetailedStatus,
          // A new wake starts without the last one's failure reason.
          ...(status === 'waking' && id in s.agentLaunchFailure
            ? { agentLaunchFailure: omitRecordKey(s.agentLaunchFailure, id) }
            : {}),
        };
      });
    },

    handleHookEvent: (agentId, event) => {
      const agent = get().agents[agentId];
      if (!agent) return;

      // Read from the screen of a CLI without hooks (#4634). It can end a waiting
      // state, because the prompt box is back, but doesn't wake an agent.
      if (event.terminalState) {
        if (agent.status !== 'running') return;
        set((s) => ({ agentDetailedStatus: { ...s.agentDetailedStatus, [agentId]: {
          state: event.terminalState, message: event.terminalState === 'working' ? 'Working' : 'Idle', timestamp: event.timestamp,
        } } }));
        return;
      }

      // If a sleeping/error agent sends a hook event, it was woken externally
      // (e.g. via annex). Transition to 'running' so the store reflects the
      // actual PTY state. The kinds that only report the end of something can
      // arrive after the exit, so they don't count as a wake (#4448).
      if (agent.status !== 'running') {
        if (event.kind === 'stop' || event.kind === 'permission_resolved' || event.kind === 'post_tool') return;
        set((s) => {
          const a = s.agents[agentId];
          if (!a) return s;
          return {
            agents: {
              ...s.agents,
              [agentId]: { ...a, status: 'running', exitCode: undefined, errorMessage: undefined },
            },
            agentSpawnedAt: { ...s.agentSpawnedAt, [agentId]: Date.now() },
            agentTerminalAt: omitRecordKey(s.agentTerminalAt, agentId),
          };
        });
      }

      // Guard: don't let non-actionable events overwrite a pending permission
      // state. Only pre_tool (permission granted, tool executing), a new
      // permission_request, or permission_resolved (decision sent back to
      // the agent) should clear the needs_permission state.
      const currentState = get().agentDetailedStatus[agentId]?.state;
      if ((currentState === 'needs_permission' || currentState === 'waiting_input') && !event.terminalPrompt) {
        if (event.kind !== 'pre_tool' && event.kind !== 'permission_request' && event.kind !== 'permission_resolved') {
          return;
        }
      }

      if (event.terminalPrompt) {
        set((s) => ({ agentDetailedStatus: { ...s.agentDetailedStatus, [agentId]: {
          state: 'waiting_input', message: event.terminalPrompt.label, terminalPrompt: event.terminalPrompt, timestamp: event.timestamp,
        } } }));
        return;
      }
      const detailed = detailedStatusFor(event);
      if (!detailed) return;
      set((s) => ({
        agentDetailedStatus: { ...s.agentDetailedStatus, [agentId]: { ...detailed, timestamp: event.timestamp } },
      }));
    },

    /** Periodic cleanup for stale detailed statuses and lingering completed quick agents */
    clearStaleStatuses: () => {
      set((state) => {
        const now = Date.now();
        const stale = Object.entries(state.agentDetailedStatus)
          .filter(([agentId, status]) => state.agents[agentId]?.status === 'running'
            // Permission states shouldn't auto-clear — agent is waiting for user
            && status.state !== 'needs_permission' && status.state !== 'waiting_input'
            && now - status.timestamp > STALE_THRESHOLD_MS)
          .map(([agentId]) => agentId);
        const updated = omitRecordKeys(state.agentDetailedStatus, new Set(stale));
        const workingState = { ...state, agentDetailedStatus: updated };

        const protectedIdsSet = protectedAgentIds(workingState);
        const completedQuickAgents = Object.values(workingState.agents)
          .filter(
            (agent) => agent.kind === 'quick' && agent.status === 'sleeping' && !protectedIdsSet.has(agent.id),
          )
          .map((agent) => ({
            id: agent.id,
            terminalAt: workingState.agentTerminalAt[agent.id] ?? workingState.agentSpawnedAt[agent.id] ?? 0,
          }))
          .sort((left, right) => right.terminalAt - left.terminalAt);

        const quickIdsToRemove = new Set(completedQuickAgents
          .filter((agent, i) => i >= MAX_COMPLETED_QUICK_AGENTS
            || (agent.terminalAt > 0 && now - agent.terminalAt > COMPLETED_QUICK_AGENT_RETENTION_MS))
          .map((agent) => agent.id));

        let result: Partial<AgentState>;
        if (quickIdsToRemove.size === 0) {
          result = stale.length > 0 ? { agentDetailedStatus: updated } : {};
        } else {
          result = removeAgentsFromState(workingState, quickIdsToRemove) as Partial<AgentState>;
        }

        // Phase 3: Evict orphaned spawn/terminal entries for agents that no longer exist.
        const currentAgents = result.agents ?? state.agents;
        const currentSpawnedAt = result.agentSpawnedAt ?? state.agentSpawnedAt;
        const currentTerminalAt = result.agentTerminalAt ?? state.agentTerminalAt;

        // Find orphaned IDs across both maps
        const orphanedIds = new Set([...Object.keys(currentSpawnedAt), ...Object.keys(currentTerminalAt)]
          .filter((id) => !(id in currentAgents)));

        if (orphanedIds.size > 0) {
          result.agentSpawnedAt = omitRecordKeys(currentSpawnedAt, orphanedIds);
          result.agentTerminalAt = omitRecordKeys(currentTerminalAt, orphanedIds);
        }

        return Object.keys(result).length > 0 ? result : state;
      });
    },
  };
}
