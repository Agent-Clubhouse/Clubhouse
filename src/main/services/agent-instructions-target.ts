/** Main-only ordinary instruction target. No managed delivery. */
import * as path from 'path';
import { isAgentRunning } from './agent-system';
import { captureRegisteredAgentTarget } from './registered-agent-target';

export async function captureAgentInstructionsTarget(projectPath: string, agentId: string, requestedRoot?: string, mutable = false) {
  const target = await captureRegisteredAgentTarget({
    prefix: 'agent_instructions',
    refuseAgent: agent => agent.managed !== undefined ? 'target_changed' : undefined,
    refuseRoot: root => requestedRoot !== undefined && (!path.isAbsolute(requestedRoot) || path.resolve(requestedRoot) !== path.resolve(root)) ? 'target_changed' : undefined,
    refuseProvider: provider => !provider.inspectInstructions || !provider.instructionsPathOf ? 'target_changed' : undefined,
    conventions: () => null,
  }, projectPath, agentId);
  const current = () => {
    target.current();
    if (mutable && isAgentRunning(agentId)) throw new Error('agent_instructions_agent_running');
  };
  try { current(); }
  catch (error) { await target.close(); throw error; }
  return { ...target, root: target.agent.worktreePath ?? target.project.path, current };
}
