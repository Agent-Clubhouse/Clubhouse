import { captureRegisteredAgentTarget } from './registered-agent-target';

/** Registered ordinary permission target. */
export const captureAgentPermissionsTarget = (projectPath: string, agentId: string) =>
  captureRegisteredAgentTarget({ prefix: 'agent_permissions', conventions: all => all }, projectPath, agentId);
