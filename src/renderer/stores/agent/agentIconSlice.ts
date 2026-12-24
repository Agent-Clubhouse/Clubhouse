import { Agent } from '../../../shared/types';
import { AgentIconSlice, GetAgentState, SetAgentState } from './types';
import { omitRecordKey, patchAgent } from './agentUtils';

export function createIconSlice(set: SetAgentState, _get: GetAgentState): AgentIconSlice {
  return {
    agentIcons: {},

    pickAgentIcon: async () => {
      return window.clubhouse.agent.pickIcon();
    },

    saveAgentIcon: async (agentId, projectPath, dataUrl) => {
      const filename = await window.clubhouse.agent.saveIcon(projectPath, agentId, dataUrl);
      if (!filename) return;
      set((s) => {
        if (!s.agents[agentId]) return s;
        return { ...patchAgent(agentId, { icon: filename })(s), agentIcons: { ...s.agentIcons, [agentId]: dataUrl } };
      });
    },

    removeAgentIcon: async (agentId, projectPath) => {
      await window.clubhouse.agent.removeIcon(projectPath, agentId);
      set((s) => {
        if (!s.agents[agentId]) return s;
        return { ...patchAgent(agentId, { icon: undefined })(s), agentIcons: omitRecordKey(s.agentIcons, agentId) };
      });
    },

    loadAgentIcon: async (agent: Agent) => {
      if (!agent.icon) return;
      const dataUrl = await window.clubhouse.agent.readIcon(agent.icon);
      if (dataUrl) {
        set((s) => ({
          agentIcons: { ...s.agentIcons, [agent.id]: dataUrl },
        }));
      }
    },
  };
}
