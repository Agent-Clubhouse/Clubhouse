import type { Agent, DurableConfigUpdates } from '../../../../shared/types';
import { patchAgent } from '../../../stores/agent/agentUtils';
import { useAgentStore } from '../../../stores/agentStore';

/** Writes to one agent's durable config. Without a project there is nowhere to write, and `useConfirmedSave` refuses first. */
export const agentConfigWriter = (projectPath: string | undefined, agentId: string) =>
  (updates: DurableConfigUpdates) => window.clubhouse.agent.updateDurableConfig(projectPath as string, agentId, updates);

/** Changes fields of an agent the app is showing. */
export const patchShownAgent = (agentId: string, patch: Partial<Agent>) => useAgentStore.setState(patchAgent(agentId, patch));
