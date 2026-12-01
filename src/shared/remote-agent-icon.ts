import { ICON_DATA_URL_MAX_LENGTH } from './icon-limits';
import { HOST_OPERATION_LIMITS, isHostOperationAdmission, isHostOperationReceipt, isRevision, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';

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
export interface AgentIconTarget { projectId: string; agentId: string }
export interface AgentIconView {
  version: 1;
  target: AgentIconTarget;
  revision: string;
  hasImage: boolean;
  emoji: string | null;
  /** Local parity: the settings card locks an awake agent's icon. */
  editable: boolean;
  reason?: 'agent_running';
}
export type AgentIconChange =
  | { target: AgentIconTarget; revision: string; action: 'set'; image: string }
  | { target: AgentIconTarget; revision: string; action: 'remove' };
export interface AgentIconSummary { action: 'set' | 'remove'; bytes: number; digest: string | null }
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

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(v);
export const isAgentIconTarget = (v: unknown): v is AgentIconTarget => object(v)
  && Object.keys(v).every(k => k === 'projectId' || k === 'agentId') && id(v.projectId) && id(v.agentId);
export const sameAgentIconTarget = (a: AgentIconTarget, b: AgentIconTarget) => a.projectId === b.projectId && a.agentId === b.agentId;

export function isAgentIconView(v: unknown, target: AgentIconTarget): v is AgentIconView {
  return object(v) && v.version === 1 && isAgentIconTarget(v.target) && sameAgentIconTarget(v.target, target) && isRevision(v.revision)
    && typeof v.hasImage === 'boolean' && (v.emoji === null || typeof v.emoji === 'string' && v.emoji.length <= 64)
    && typeof v.editable === 'boolean' && (v.reason === undefined || v.reason === 'agent_running')
    && Object.keys(v).every(k => ['version', 'target', 'revision', 'hasImage', 'emoji', 'editable', 'reason'].includes(k));
}
const isSummary = (s: unknown): s is AgentIconSummary => object(s) && (s.action === 'set' || s.action === 'remove')
  && Number.isSafeInteger(s.bytes) && (s.bytes as number) >= 0 && (s.bytes as number) <= AGENT_ICON_LIMITS.dataUrlChars
  && (s.digest === null || isRevision(s.digest)) && (s.action === 'set') === (s.digest !== null);
export function isAgentIconAdmission(v: unknown, change: AgentIconChange): v is AgentIconAdmission {
  return isHostOperationAdmission(v, isSummary) && v.summary.action === change.action;
}
export function isAgentIconReceipt(v: unknown, target: AgentIconTarget, operation: string): v is AgentIconReceipt {
  return isHostOperationReceipt(v, operation, AGENT_ICON_ERROR_PREFIX, isAgentIconTarget) && sameAgentIconTarget(v.subject, target);
}
