import type { HostOperationAdmission, HostOperationReceipt } from './remote-host-operation';
import { agentFileContract, isAgentFileTarget, isBoundedText, sameAgentFileTarget,
  type AgentFileChange, type AgentFileSource, type AgentFileSummary, type AgentFileTarget, type AgentFileView } from './remote-agent-file';

export const AGENT_INSTRUCTIONS_LIMITS = { textBytes: 32 * 1024, encodedBytes: 256 * 1024 } as const;
export type AgentInstructionsTarget = AgentFileTarget;
export type AgentInstructionsSource = AgentFileSource;
export type AgentInstructionsView = AgentFileView<AgentInstructionsTarget, AgentInstructionsSource, 'agent_running'>;
export type AgentInstructionsChange = AgentFileChange<AgentInstructionsTarget>;
/** Controller IPC only. The document proof never belongs in a host HTTP body. */
export type LocalAgentInstructionsView = AgentInstructionsView & { readProof: string };
export type LocalAgentInstructionsChange = AgentInstructionsChange & { readProof: string };
export type AgentInstructionsSummary = AgentFileSummary<AgentInstructionsSource>;
export interface AgentInstructionsResult { saved: true }
export type AgentInstructionsAdmission = HostOperationAdmission<AgentInstructionsSummary>;
export type AgentInstructionsReceipt = HostOperationReceipt<AgentInstructionsTarget, AgentInstructionsResult>;

export const AGENT_INSTRUCTIONS = agentFileContract<AgentInstructionsTarget, AgentInstructionsSource, 'agent_running', AgentInstructionsResult>({
  prefix: 'agent_instructions', bytes: AGENT_INSTRUCTIONS_LIMITS.encodedBytes,
  isTarget: isAgentFileTarget, sameTarget: sameAgentFileTarget,
  isText: (value): value is string => isBoundedText(value, AGENT_INSTRUCTIONS_LIMITS.textBytes), readOnly: 'agent_running',
});
