import { isPermissionRules } from './permission-rules';
import { isHostOperationAdmission, isHostOperationReceipt, isRevision, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';

/** The bound is on complete serialized messages, not a separate raw-text limit. */
export const AGENT_PERMISSIONS_LIMITS = { encodedBytes: 256 * 1024 } as const;
export const AGENT_PERMISSIONS_ERROR_PREFIX = 'agent_permissions';
export const EMPTY_PERMISSION_RULES = '{}';
export interface AgentPermissionsTarget { projectId: string; agentId: string }
export interface AgentPermissionsSource {
  provider: string; relative: string; scope: 'agent-worktree' | 'shared-project-root'; missing: boolean;
}
export interface AgentPermissionsView extends AgentPermissionsSource {
  version: 1; target: AgentPermissionsTarget; revision: string; content: string; editable: boolean; reason?: 'unsupported';
}
export interface AgentPermissionsChange { target: AgentPermissionsTarget; revision: string; content: string }
export interface LocalAgentPermissionsView extends AgentPermissionsView { readProof: string }
export interface LocalAgentPermissionsChange extends AgentPermissionsChange { readProof: string }
export interface AgentPermissionsSummary extends AgentPermissionsSource { content: string }
export type AgentPermissionsResult = { saved: true };
export type AgentPermissionsAdmission = HostOperationAdmission<AgentPermissionsSummary>;
export type AgentPermissionsReceipt = HostOperationReceipt<AgentPermissionsTarget, AgentPermissionsResult>;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(v);
export const isAgentPermissionsTarget = (v: unknown): v is AgentPermissionsTarget => object(v) && keys(v, ['projectId', 'agentId']) && id(v.projectId) && id(v.agentId) && v.projectId !== 'dispatcher';
export const sameAgentPermissionsTarget = (a: AgentPermissionsTarget, b: AgentPermissionsTarget) => a.projectId === b.projectId && a.agentId === b.agentId;
export function permissionsMessageFits(value: unknown): boolean {
  try { return new TextEncoder().encode(JSON.stringify(value)).length <= AGENT_PERMISSIONS_LIMITS.encodedBytes; } catch { return false; }
}
export function isAgentPermissionsText(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  // JSON encoding cannot shrink UTF8 bytes. This fast bound avoids oversized allocations.
  if (value.length > AGENT_PERMISSIONS_LIMITS.encodedBytes) return false;
  const encoded = new TextEncoder().encode(value);
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(encoded) === value && permissionsMessageFits({ content: value });
}
const source = (v: Record<string, unknown>) => typeof v.provider === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(v.provider)
  && typeof v.relative === 'string' && v.relative.length <= 4096 && v.relative.split(/[\\/]/).every(part => !!part && part !== '.' && part !== '..' && !part.includes(':'))
  && ![...v.relative].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  && ['agent-worktree', 'shared-project-root'].includes(String(v.scope)) && typeof v.missing === 'boolean';
const rulesText = (text: string) => { try { return isPermissionRules(JSON.parse(text)); } catch { return false; } };
export function isAgentPermissionsView(v: unknown, target: AgentPermissionsTarget): v is AgentPermissionsView {
  return object(v) && keys(v, ['version', 'target', 'revision', 'content', 'provider', 'relative', 'scope', 'missing', 'editable', 'reason'])
    && v.version === 1 && isAgentPermissionsTarget(v.target) && sameAgentPermissionsTarget(v.target, target) && isRevision(v.revision)
    && isAgentPermissionsText(v.content) && rulesText(v.content) && source(v) && typeof v.editable === 'boolean' && permissionsMessageFits(v)
    && (v.reason === undefined || v.reason === 'unsupported' && v.editable === false);
}
/** Shape only, so controller boundaries can distinguish a size refusal from malformed input. */
export function isAgentPermissionsChangeShape(v: unknown): v is AgentPermissionsChange {
  return object(v) && keys(v, ['target', 'revision', 'content']) && isAgentPermissionsTarget(v.target) && isRevision(v.revision) && typeof v.content === 'string';
}
export function isAgentPermissionsChange(v: unknown): v is AgentPermissionsChange {
  return isAgentPermissionsChangeShape(v) && isAgentPermissionsText(v.content);
}
export function isAgentPermissionsAdmission(v: unknown, change: AgentPermissionsChange): v is AgentPermissionsAdmission {
  return isHostOperationAdmission(v, (s): s is AgentPermissionsSummary => object(s) && keys(s, ['provider', 'relative', 'scope', 'missing', 'content'])
    && source(s) && s.content === change.content && isAgentPermissionsText(s.content)) && permissionsMessageFits(v);
}
export function isAgentPermissionsReceipt(v: unknown, target: AgentPermissionsTarget, operation: string): v is AgentPermissionsReceipt {
  return isHostOperationReceipt(v, operation, AGENT_PERMISSIONS_ERROR_PREFIX, isAgentPermissionsTarget,
    (r): r is AgentPermissionsResult => object(r) && keys(r, ['saved']) && r.saved === true)
    && sameAgentPermissionsTarget(v.subject, target) && (v.result === undefined || v.applied === true);
}
