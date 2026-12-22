import { isPermissionRules } from './permission-rules';
import type { HostOperationAdmission, HostOperationReceipt } from './remote-host-operation';
import { agentFileContract, isAgentFileTarget, isMessageText, messageFits, sameAgentFileTarget,
  type AgentFileChange, type AgentFileSource, type AgentFileSummary, type AgentFileTarget, type AgentFileView } from './remote-agent-file';

/** The bound is on complete serialized messages, not a separate raw-text limit. */
const AGENT_PERMISSIONS_LIMITS = { encodedBytes: 256 * 1024 } as const;
export const EMPTY_PERMISSION_RULES = '{}';
export type AgentPermissionsTarget = AgentFileTarget;
export interface AgentPermissionsSource extends AgentFileSource { missing: boolean }
export type AgentPermissionsView = AgentFileView<AgentPermissionsTarget, AgentPermissionsSource, 'unsupported'>;
export type AgentPermissionsChange = AgentFileChange<AgentPermissionsTarget>;
export type LocalAgentPermissionsView = AgentPermissionsView & { readProof: string };
export type LocalAgentPermissionsChange = AgentPermissionsChange & { readProof: string };
export type AgentPermissionsSummary = AgentFileSummary<AgentPermissionsSource>;
export interface AgentPermissionsResult { saved: true }
export type AgentPermissionsAdmission = HostOperationAdmission<AgentPermissionsSummary>;
export type AgentPermissionsReceipt = HostOperationReceipt<AgentPermissionsTarget, AgentPermissionsResult>;

export const AGENT_PERMISSIONS = agentFileContract<AgentPermissionsTarget, AgentPermissionsSource, 'unsupported', AgentPermissionsResult>({
  prefix: 'agent_permissions', bytes: AGENT_PERMISSIONS_LIMITS.encodedBytes,
  isTarget: isAgentFileTarget, sameTarget: sameAgentFileTarget,
  isText: (value): value is string => isMessageText(value, AGENT_PERMISSIONS_LIMITS.encodedBytes), fits: message => messageFits(message, AGENT_PERMISSIONS_LIMITS.encodedBytes),
  isShown(content) { try { return isPermissionRules(JSON.parse(content)); } catch { return false; /* telemetry-exempt: text that is not JSON holds no rules. */ } },
  extra: { keys: ['missing'], isValid: value => typeof value.missing === 'boolean' },
  readOnly: 'unsupported',
});
