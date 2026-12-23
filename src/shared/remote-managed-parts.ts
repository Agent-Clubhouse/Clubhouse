/** Instruction-block slice. Skills/MCP use a later staged-transport extension, not a smaller content cap. */
import { isManagedSetupTarget, sameManagedSetupTarget, type ManagedSetupTarget } from './remote-managed-setup';
import { isRevision, isHostOperationAdmission, isHostOperationReceipt, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';
import { isRecord, onlyKeys } from './records';
export const MANAGED_PARTS_PREFIX = 'managed_parts';
export const MANAGED_PARTS_LIMITS = { blockBytes: 1024 * 1024, encodedBytes: 8 * 1024 * 1024 - 64 * 1024 } as const;
export interface ManagedPartTarget extends ManagedSetupTarget { partId?: string }
export interface ManagedBlockDraft { name: string; description: string; content: string }
export interface ManagedBlock extends ManagedBlockDraft { id: string; revision: number; builtin: boolean; forkedFrom?: string }
export interface ManagedPartView { version: 1; target: ManagedPartTarget; revision: string; part: ManagedBlock | null; selected: boolean;
  consumers: Array<{ name: string; project: string; running: boolean }>; templates: string[] }
export type ManagedPartAction = 'create' | 'update' | 'fork' | 'back_to_shared';
export interface ManagedPartChange { target: ManagedPartTarget; revision: string; action: ManagedPartAction; draft?: ManagedBlockDraft }
export interface LocalManagedPartView extends ManagedPartView { readProof: string }
export interface LocalManagedPartChange extends ManagedPartChange { readProof: string }
export interface ManagedPartSummary { action: ManagedPartAction; draft: ManagedBlockDraft; shared: boolean }
export interface ManagedPartResult { partId?: string; complete: boolean; catalog: 'committed' | 'not_changed' | 'unknown'; metadata: 'saved' | 'not_changed' | 'unknown'; selection: 'observed' | 'not_requested' | 'unknown' | 'conflict' }
export type ManagedPartAdmission = HostOperationAdmission<ManagedPartSummary>;
export type ManagedPartReceipt = HostOperationReceipt<ManagedPartTarget, ManagedPartResult>;
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(v);
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
// Account for the JSON body string inside the existing reverse control frame as well as direct HTTP.
const fits = (v: unknown) => new TextEncoder().encode(JSON.stringify({ body: JSON.stringify(v) })).length <= MANAGED_PARTS_LIMITS.encodedBytes;
export const isManagedBlockText = (v: unknown): v is string => typeof v === 'string' && new TextEncoder().encode(v).length <= MANAGED_PARTS_LIMITS.blockBytes;
export const isManagedBlockDraft = (v: unknown): v is ManagedBlockDraft => isRecord(v) && onlyKeys(v, ['name', 'description', 'content'])
  && text(v.name, 200) && typeof v.description === 'string' && isManagedBlockText(v.content);
export const isManagedPartTarget = (v: unknown): v is ManagedPartTarget => isRecord(v) && onlyKeys(v, ['projectId', 'agentId', 'partId'])
  && isManagedSetupTarget({ projectId: v.projectId, agentId: v.agentId }) && (v.partId === undefined || id(v.partId));
export const sameManagedPartTarget = (a: ManagedPartTarget, b: ManagedPartTarget) => sameManagedSetupTarget(a, b) && a.partId === b.partId;
const block = (v: unknown): v is ManagedBlock => isRecord(v) && onlyKeys(v, ['id', 'revision', 'builtin', 'forkedFrom', 'name', 'description', 'content'])
  && id(v.id) && Number.isSafeInteger(v.revision) && Number(v.revision) > 0 && typeof v.builtin === 'boolean' && (v.forkedFrom === undefined || id(v.forkedFrom))
  && isManagedBlockDraft({ name: v.name, description: v.description, content: v.content });
export function isManagedPartView(v: unknown, target: ManagedPartTarget): v is ManagedPartView {
  return isRecord(v) && onlyKeys(v, ['version', 'target', 'revision', 'part', 'selected', 'consumers', 'templates']) && v.version === 1
    && isManagedPartTarget(v.target) && sameManagedPartTarget(v.target, target) && isRevision(v.revision)
    && (target.partId ? block(v.part) && v.part.id === target.partId : v.part === null) && typeof v.selected === 'boolean'
    && Array.isArray(v.consumers) && v.consumers.every(c => isRecord(c) && onlyKeys(c, ['name', 'project', 'running']) && text(c.name, 200) && text(c.project, 200) && typeof c.running === 'boolean')
    && Array.isArray(v.templates) && v.templates.every(t => text(t, 200)) && fits(v);
}
export const isManagedPartChange = (v: unknown): v is ManagedPartChange => isRecord(v) && onlyKeys(v, ['target', 'revision', 'action', 'draft']) && isManagedPartTarget(v.target) && isRevision(v.revision)
  && (v.action === 'create' && !v.target.partId && isManagedBlockDraft(v.draft)
    || v.action === 'update' && !!v.target.partId && isManagedBlockDraft(v.draft)
    || (v.action === 'fork' || v.action === 'back_to_shared') && !!v.target.partId && v.draft === undefined) && fits(v);
export const cleanedManagedBlock = (v: ManagedBlockDraft): ManagedBlockDraft => ({ name: v.name.trim(), description: v.description.trim(), content: v.content });
export function isManagedPartAdmission(v: unknown, change: ManagedPartChange): v is ManagedPartAdmission {
  return isHostOperationAdmission(v, (s): s is ManagedPartSummary => isRecord(s) && onlyKeys(s, ['action', 'draft', 'shared']) && s.action === change.action && s.shared === (change.action === 'update')
    && isManagedBlockDraft(s.draft) && (!change.draft || JSON.stringify(s.draft) === JSON.stringify(cleanedManagedBlock(change.draft))) && fits(s));
}
/** Checks a receipt for a change to an instruction block, skill or MCP server; only the prefix of its error codes differs. */
export const managedPartReceiptCheck = (prefix: string) => (v: unknown, target: ManagedPartTarget, operation: string): v is ManagedPartReceipt =>
  isHostOperationReceipt(v, operation, prefix, isManagedPartTarget, (r): r is ManagedPartResult => isRecord(r)
    && onlyKeys(r, ['partId', 'complete', 'catalog', 'metadata', 'selection']) && (r.partId === undefined || isManagedPartTarget({ ...target, partId: r.partId })) && typeof r.complete === 'boolean'
    && ['committed', 'not_changed', 'unknown'].includes(String(r.catalog)) && ['saved', 'not_changed', 'unknown'].includes(String(r.metadata))
    && ['observed', 'not_requested', 'unknown', 'conflict'].includes(String(r.selection))
    && (!r.complete || !!r.partId && r.catalog !== 'unknown' && r.metadata !== 'unknown' && (r.selection === 'observed' || r.selection === 'not_requested')))
    && sameManagedPartTarget(v.subject, target) && (v.applied !== true || v.result !== undefined) && (v.applied !== false || v.result === undefined);
export const isManagedPartReceipt = managedPartReceiptCheck(MANAGED_PARTS_PREFIX);
