import { ICON_DATA_URL_MAX_LENGTH } from './icon-limits';
import { HOST_OPERATION_LIMITS, isHostOperationAdmission, isHostOperationReceipt, isRevision, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';
import { closedRecord, isBoolean, matching, nullable, oneOf, openRecord, optional, text, whole, type Checked } from './shapes';

/**
 * Agent icon upload and removal on a selected host: the one shared path for the agent settings page
 * and any later setup editor (#3993). The controller's own file choice and crop produce a PNG data
 * URL, exactly what the local Choose image dialog saves. The host validates the bytes and applies
 * them with the same writer the local settings card uses. Nothing here is a path.
 *
 *   read    GET  /api/v1/projects/:id/agents/:id/icon             -> AgentIconView
 *   review  POST /api/v1/projects/:id/agents/:id/icon/reviews     -> AgentIconAdmission
 *   submit  POST /api/v1/agent-icon/operations                    -> AgentIconReceipt (202)
 *   status  GET  /api/v1/agent-icon/operations/:id                -> AgentIconReceipt
 *
 * The review binds the view's revision, so a change made on the host since the read is refused. A lost
 * submit reply is recovered only by status; the admission is never submitted again.
 */

const id = matching(/^[a-zA-Z0-9_-]{1,200}$/);
export const isAgentIconTarget = closedRecord({ projectId: id, agentId: id });
export type AgentIconTarget = Checked<typeof isAgentIconTarget>;
const isView = closedRecord({
  version: oneOf(1), target: isAgentIconTarget, revision: isRevision, hasImage: isBoolean, emoji: nullable(text(64)),
  /** Local parity: the settings card locks an awake agent's icon. */
  editable: isBoolean,
  reason: optional(oneOf('agent_running')),
});
export type AgentIconView = Checked<typeof isView>;
export type AgentIconChange =
  | { target: AgentIconTarget; revision: string; action: 'set'; image: string }
  | { target: AgentIconTarget; revision: string; action: 'remove' };
export type AgentIconSummary = Checked<typeof summaryShape>;
export type AgentIconAdmission = HostOperationAdmission<AgentIconSummary>;
export type AgentIconReceipt = HostOperationReceipt<AgentIconTarget>;

/** The same image bound as local: the data URL the crop dialog hands the save call. */
export const AGENT_ICON_LIMITS = {
  dataUrlChars: ICON_DATA_URL_MAX_LENGTH,
  bodyBytes: ICON_DATA_URL_MAX_LENGTH + 4096,
  maxPixels: 4096,
  records: HOST_OPERATION_LIMITS.records,
} as const;
export const AGENT_ICON_ERROR_PREFIX = 'agent_icon';
export const AGENT_ICON_PNG_PREFIX = 'data:image/png;base64,';

export const sameAgentIconTarget = (a: AgentIconTarget, b: AgentIconTarget) => a.projectId === b.projectId && a.agentId === b.agentId;

export const isAgentIconView = (v: unknown, target: AgentIconTarget): v is AgentIconView => isView(v) && sameAgentIconTarget(v.target, target);
const summaryShape = openRecord({ action: oneOf('set', 'remove'), bytes: whole(0, AGENT_ICON_LIMITS.dataUrlChars), digest: nullable(isRevision) });
const isSummary = (s: unknown): s is AgentIconSummary => summaryShape(s) && (s.action === 'set') === (s.digest !== null);
export function isAgentIconAdmission(v: unknown, change: AgentIconChange): v is AgentIconAdmission {
  return isHostOperationAdmission(v, isSummary) && v.summary.action === change.action;
}
export function isAgentIconReceipt(v: unknown, target: AgentIconTarget, operation: string): v is AgentIconReceipt {
  return isHostOperationReceipt(v, operation, AGENT_ICON_ERROR_PREFIX, isAgentIconTarget) && sameAgentIconTarget(v.subject, target);
}
