import { isManagedPartTarget, sameManagedPartTarget, type ManagedPartTarget, type ManagedPartAction, type ManagedPartResult } from './remote-managed-parts';
import { isRevision, isOperationId, isHostOperationAdmission, isHostOperationReceipt, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';
import { MANAGED_SKILL_CONTROL_BYTES, isManagedPayloadDescriptor, type ManagedPayloadDescriptor } from './remote-managed-payloads';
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
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const integer = (v: unknown, max: number) => Number.isSafeInteger(v) && Number(v) >= 0 && Number(v) <= max;
/** Structural shape only, with no remote-only command/URL/argument/env count or byte cap. */
export function isManagedMcpDraft(v: unknown): v is ManagedMcpDraft {
  if (!object(v) || !keys(v, ['name', 'description', 'content']) || !text(v.name, 200) || typeof v.description !== 'string' || !object(v.content)
    || !keys(v.content, ['serverKey', 'transport', 'command', 'args', 'url', 'envVars'])) return false;
  const c = v.content;
  return typeof c.serverKey === 'string' && ['stdio', 'http', 'sse'].includes(String(c.transport))
    && (c.command === undefined || typeof c.command === 'string') && (c.url === undefined || typeof c.url === 'string')
    && ['args', 'envVars'].every(key => c[key] === undefined || Array.isArray(c[key]) && c[key].every(item => typeof item === 'string'));
}
export const isLocalManagedMcpChange = (v: unknown): v is LocalManagedMcpChange => object(v) && keys(v, ['target', 'revision', 'action', 'draft', 'readProof'])
  && isManagedPartTarget(v.target) && isRevision(v.revision) && isRevision(v.readProof)
  && (v.action === 'create' && !v.target.partId && isManagedMcpDraft(v.draft) || v.action === 'update' && !!v.target.partId && isManagedMcpDraft(v.draft)
    || (v.action === 'fork' || v.action === 'back_to_shared') && !!v.target.partId && v.draft === undefined);
export const isManagedMcpChange = (v: unknown): v is ManagedMcpChange => object(v) && keys(v, ['target', 'revision', 'action', 'stage'])
  && isManagedPartTarget(v.target) && isRevision(v.revision)
  && ((v.action === 'create' && !v.target.partId || v.action === 'update' && !!v.target.partId)
    ? object(v.stage) && keys(v.stage, ['session', 'digest']) && isOperationId(v.stage.session) && isRevision(v.stage.digest)
    : (v.action === 'fork' || v.action === 'back_to_shared') && !!v.target.partId && v.stage === undefined);
function viewMetadata(v: Record<string, unknown>, target: ManagedPartTarget) {
  return v.version === 1 && isManagedPartTarget(v.target) && sameManagedPartTarget(v.target, target) && isRevision(v.revision) && typeof v.selected === 'boolean'
    && Array.isArray(v.consumers) && v.consumers.every(c => object(c) && keys(c, ['name', 'project', 'running']) && text(c.name, 200) && text(c.project, 200) && typeof c.running === 'boolean')
    && Array.isArray(v.templates) && v.templates.every(t => text(t, 200));
}
function partMetadata(p: Record<string, unknown>, target: ManagedPartTarget) {
  return !!target.partId && p.id === target.partId && text(p.name, 200) && typeof p.description === 'string'
    && integer(p.revision, Number.MAX_SAFE_INTEGER) && Number(p.revision) > 0 && typeof p.builtin === 'boolean'
    && (p.forkedFrom === undefined || isManagedPartTarget({ ...target, partId: p.forkedFrom }));
}
export function isManagedMcpHeader(v: unknown, target: ManagedPartTarget): v is ManagedMcpHeader {
  if (!object(v) || !keys(v, ['version', 'target', 'revision', 'part', 'payload', 'selected', 'consumers', 'templates']) || !viewMetadata(v, target)) return false;
  if (!target.partId) return v.part === null && v.payload === null;
  return object(v.part) && keys(v.part, ['id', 'name', 'description', 'revision', 'builtin', 'forkedFrom']) && partMetadata(v.part, target)
    && isManagedPayloadDescriptor(v.payload) && v.payload.mode === 'read' && v.payload.state === 'sealed';
}
export function isManagedMcpView(v: unknown, target: ManagedPartTarget): v is ManagedMcpView {
  return object(v) && keys(v, ['version', 'target', 'revision', 'part', 'selected', 'consumers', 'templates']) && viewMetadata(v, target)
    && (target.partId ? object(v.part) && keys(v.part, ['id', 'name', 'description', 'revision', 'builtin', 'forkedFrom', 'content']) && partMetadata(v.part, target)
      && isManagedMcpDraft({ name: v.part.name, description: v.part.description, content: v.part.content }) : v.part === null);
}
/** Matches native MCP normalization: empty argument/env lists are omitted, literal strings stay literal. */
export const cleanedManagedMcpDraft = (v: ManagedMcpDraft): ManagedMcpDraft => ({ name: v.name.trim(), description: v.description.trim(), content: {
  serverKey: v.content.serverKey, transport: v.content.transport,
  ...(v.content.command !== undefined && { command: v.content.command }), ...(v.content.url !== undefined && { url: v.content.url }),
  ...(v.content.args?.length && { args: [...v.content.args] }), ...(v.content.envVars?.length && { envVars: [...v.content.envVars] }),
} });
function mcpSummary(s: unknown, action: ManagedPartAction): s is ManagedMcpSummary {
  return object(s) && keys(s, ['action', 'name', 'description', 'serverKey', 'transport', 'payloadHash', 'shared', 'stageDigest'])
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
  return isHostOperationReceipt(v, operation, MANAGED_MCPS_PREFIX, isManagedPartTarget, (r): r is ManagedPartResult => object(r)
    && keys(r, ['partId', 'complete', 'catalog', 'metadata', 'selection']) && (r.partId === undefined || isManagedPartTarget({ ...target, partId: r.partId })) && typeof r.complete === 'boolean'
    && ['committed', 'not_changed', 'unknown'].includes(String(r.catalog)) && ['saved', 'not_changed', 'unknown'].includes(String(r.metadata))
    && ['observed', 'not_requested', 'unknown', 'conflict'].includes(String(r.selection))
    && (!r.complete || !!r.partId && r.catalog !== 'unknown' && r.metadata !== 'unknown' && (r.selection === 'observed' || r.selection === 'not_requested')))
    && sameManagedPartTarget(v.subject, target) && (v.applied !== true || v.result !== undefined) && (v.applied !== false || v.result === undefined);
}
