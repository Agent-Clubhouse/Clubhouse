import type { HostOperationAdmission, HostOperationReceipt } from './remote-host-operation';
import { onlyKeys } from './records';
import { agentFileContract, isAgentFileTarget, isMessageText, messageFits, sameAgentFileTarget,
  type AgentFileChange, type AgentFileSource, type AgentFileSummary, type AgentFileTarget, type AgentFileView } from './remote-agent-file';

/** The bound is on complete serialized messages, not a separate raw-text limit. */
export const AGENT_PROVIDER_MCP_LIMITS = { encodedBytes: 256 * 1024 } as const;
export const MISSING_PROVIDER_MCP_JSON = '{\n  "mcpServers": {}\n}';
export type AgentProviderMcpTarget = AgentFileTarget;
export interface AgentProviderMcpSource extends AgentFileSource { missing: boolean; warning?: string }
export type AgentProviderMcpView = AgentFileView<AgentProviderMcpTarget, AgentProviderMcpSource, 'agent_running'>;
export type AgentProviderMcpChange = AgentFileChange<AgentProviderMcpTarget>;
export type LocalAgentProviderMcpView = AgentProviderMcpView & { readProof: string };
export type LocalAgentProviderMcpChange = AgentProviderMcpChange & { readProof: string };
export type AgentProviderMcpSummary = AgentFileSummary<AgentProviderMcpSource>;
export type AgentProviderMcpResult = { saved: true; created: boolean; cleanupFailed: boolean }
  | { saved: false; directoriesCreated: boolean | null; fileWritten: false | null; cleanupFailed: boolean };
export type AgentProviderMcpAdmission = HostOperationAdmission<AgentProviderMcpSummary>;
export type AgentProviderMcpReceipt = HostOperationReceipt<AgentProviderMcpTarget, AgentProviderMcpResult>;

export const AGENT_PROVIDER_MCP = agentFileContract<AgentProviderMcpTarget, AgentProviderMcpSource, 'agent_running', AgentProviderMcpResult>({
  prefix: 'agent_provider_mcp', bytes: AGENT_PROVIDER_MCP_LIMITS.encodedBytes,
  isTarget: isAgentFileTarget, sameTarget: sameAgentFileTarget,
  isText: (value): value is string => isMessageText(value, AGENT_PROVIDER_MCP_LIMITS.encodedBytes), fits: message => messageFits(message, AGENT_PROVIDER_MCP_LIMITS.encodedBytes),
  extra: { keys: ['missing', 'warning'], isValid: value => typeof value.missing === 'boolean' && (value.warning === undefined || typeof value.warning === 'string' && value.warning.length <= 1024) },
  readOnly: 'agent_running',
  result: {
    isResult: value => typeof value.cleanupFailed === 'boolean' && (value.saved === true
      ? onlyKeys(value, ['saved', 'created', 'cleanupFailed']) && typeof value.created === 'boolean'
      : value.saved === false && onlyKeys(value, ['saved', 'directoriesCreated', 'fileWritten', 'cleanupFailed'])
        && (value.directoriesCreated === null || typeof value.directoriesCreated === 'boolean') && (value.fileWritten === null || value.fileWritten === false)),
    // Nothing happened only when neither a folder nor the file was made.
    agrees: (result, applied) => result.saved === true ? applied === true : applied === null || applied === false && result.directoriesCreated === false && result.fileWritten === false,
  },
});
