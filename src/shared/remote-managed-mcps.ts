import { isManagedPartTarget, sameManagedPartTarget, type ManagedPartTarget, type ManagedPartAction, type ManagedPartResult } from './remote-managed-parts';
import { isRevision, isHostOperationAdmission, isHostOperationReceipt, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';
import { MANAGED_SKILL_CONTROL_BYTES, isLocalPartChange, isManagedPartView, isManagedSkillChange, isManagedSkillHeader, type ManagedPayloadDescriptor } from './remote-managed-payloads';
import { isRecord } from './records';
/** MCP content has native validation only; byte/session/expiry limits belong to staging admission. */
export const MANAGED_MCPS_PREFIX = 'managed_mcps';
export const MANAGED_MCP_CONTROL_BYTES = MANAGED_SKILL_CONTROL_BYTES;
export interface ManagedMcpDraft { name: string; description: string; content: Omit<import('./managed-agents-types').ManagedMcpContent, 'kind' | 'env'> }
export interface ManagedMcp extends ManagedMcpDraft { id: string; revision: number; builtin: boolean; forkedFrom?: string }
export interface ManagedMcpView { version: 1; target: ManagedPartTarget; revision: string; part: ManagedMcp | null; selected: boolean;
  consumers: Array<{ name: string; project: string; running: boolean }>; templates: string[] }
export interface ManagedMcpHeader extends Omit<ManagedMcpView, 'part'> { part: Omit<ManagedMcp, 'content'> | null; payload: ManagedPayloadDescriptor | null }
export interface LocalManagedMcpView extends ManagedMcpView { readProof: string }
export interface ManagedMcpChange { target: ManagedPartTarget; revision: string; action: ManagedPartAction; stage?: { session: string; digest: string } }
export interface LocalManagedMcpChange extends Omit<ManagedMcpChange, 'stage'> { readProof: string; draft?: ManagedMcpDraft }
export interface ManagedMcpSummary { action: ManagedPartAction; name: string; description: string; serverKey: string; transport: 'stdio' | 'http' | 'sse'; payloadHash: string; shared: boolean; stageDigest?: string }
export type ManagedMcpAdmission = HostOperationAdmission<ManagedMcpSummary>;
export type ManagedMcpReceipt = HostOperationReceipt<ManagedPartTarget, ManagedPartResult>;
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
/** Structural shape only, with no remote-only command/URL/argument/env count or byte cap. */
export function isManagedMcpDraft(v: unknown): v is ManagedMcpDraft {
  if (!isRecord(v) || !keys(v, ['name', 'description', 'content']) || !text(v.name, 200) || typeof v.description !== 'string' || !isRecord(v.content)
    || !keys(v.content, ['serverKey', 'transport', 'command', 'args', 'url', 'envVars'])) return false;
  const c = v.content;
  return typeof c.serverKey === 'string' && ['stdio', 'http', 'sse'].includes(String(c.transport))
    && (c.command === undefined || typeof c.command === 'string') && (c.url === undefined || typeof c.url === 'string')
    && ['args', 'envVars'].every(key => c[key] === undefined || Array.isArray(c[key]) && c[key].every(item => typeof item === 'string'));
}
export const isLocalManagedMcpChange = (v: unknown): v is LocalManagedMcpChange => isLocalPartChange(v, isManagedMcpDraft);
export const isManagedMcpChange: (v: unknown) => v is ManagedMcpChange = isManagedSkillChange;
export const isManagedMcpHeader: (v: unknown, target: ManagedPartTarget) => v is ManagedMcpHeader = isManagedSkillHeader;
export const isManagedMcpView = (v: unknown, target: ManagedPartTarget): v is ManagedMcpView => isManagedPartView(v, target, isManagedMcpDraft);
/** Matches native MCP normalization: empty argument/env lists are omitted, literal strings stay literal. */
export const cleanedManagedMcpDraft = (v: ManagedMcpDraft): ManagedMcpDraft => ({ name: v.name.trim(), description: v.description.trim(), content: {
  serverKey: v.content.serverKey, transport: v.content.transport,
  ...(v.content.command !== undefined && { command: v.content.command }), ...(v.content.url !== undefined && { url: v.content.url }),
  ...(v.content.args?.length && { args: [...v.content.args] }), ...(v.content.envVars?.length && { envVars: [...v.content.envVars] }),
} });
function mcpSummary(s: unknown, action: ManagedPartAction): s is ManagedMcpSummary {
  return isRecord(s) && keys(s, ['action', 'name', 'description', 'serverKey', 'transport', 'payloadHash', 'shared', 'stageDigest'])
    && s.action === action && s.shared === (action === 'update') && text(s.name, 200) && typeof s.description === 'string' && typeof s.serverKey === 'string' && ['stdio', 'http', 'sse'].includes(String(s.transport)) && isRevision(s.payloadHash)
    && (action === 'create' || action === 'update' ? isRevision(s.stageDigest) : s.stageDigest === undefined);
}
export function isManagedMcpAdmission(v: unknown, change: ManagedMcpChange): v is ManagedMcpAdmission {
  return isHostOperationAdmission(v, (s): s is ManagedMcpSummary => mcpSummary(s, change.action) && s.stageDigest === change.stage?.digest);
}
export function isLocalManagedMcpAdmission(v: unknown, change: LocalManagedMcpChange): v is ManagedMcpAdmission {
  return isHostOperationAdmission(v, (s): s is ManagedMcpSummary => mcpSummary(s, change.action) && (!change.draft
    || s.name === change.draft.name.trim() && s.description === change.draft.description.trim() && s.serverKey === change.draft.content.serverKey && s.transport === change.draft.content.transport));
}
export function isManagedMcpReceipt(v: unknown, target: ManagedPartTarget, operation: string): v is ManagedMcpReceipt {
  return isHostOperationReceipt(v, operation, MANAGED_MCPS_PREFIX, isManagedPartTarget, (r): r is ManagedPartResult => isRecord(r)
    && keys(r, ['partId', 'complete', 'catalog', 'metadata', 'selection']) && (r.partId === undefined || isManagedPartTarget({ ...target, partId: r.partId })) && typeof r.complete === 'boolean'
    && ['committed', 'not_changed', 'unknown'].includes(String(r.catalog)) && ['saved', 'not_changed', 'unknown'].includes(String(r.metadata))
    && ['observed', 'not_requested', 'unknown', 'conflict'].includes(String(r.selection))
    && (!r.complete || !!r.partId && r.catalog !== 'unknown' && r.metadata !== 'unknown' && (r.selection === 'observed' || r.selection === 'not_requested')))
    && sameManagedPartTarget(v.subject, target) && (v.applied !== true || v.result !== undefined) && (v.applied !== false || v.result === undefined);
}
