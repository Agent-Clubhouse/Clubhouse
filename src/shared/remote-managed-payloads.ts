import type { SkillAssetPayload } from './asset-catalog-types';
import { isManagedPartTarget, sameManagedPartTarget, type ManagedPartTarget, type ManagedPartAction, type ManagedPartResult } from './remote-managed-parts';
import { isRevision, isOperationId, isHostOperationAdmission, isHostOperationReceipt, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';
import { isRecord } from './records';
/** Private staged managed skills. Limits match the native catalog, including JSON escaping. */
export const MANAGED_SKILLS_PREFIX = 'managed_skills';
export const MANAGED_SKILL_CONTROL_BYTES = 512 * 1024;
export const MANAGED_SKILL_LIMITS = { files: 500, fileBytes: 5 * 1024 * 1024, bundleBytes: 25 * 1024 * 1024 } as const;
export interface ManagedPayloadLimits { payloadBytes: number; reservedBytes: number; chunkBytes: number; sessions: number; perOwner: number; records: number; ttlMs: number }
// Six JSON bytes per decoded byte is the worst case for native UTF-8 text. The
// extra 2 MiB allows structural overhead; metadata shares total transfer admission.
const payloadBytes = 6 * MANAGED_SKILL_LIMITS.bundleBytes + 2 * 1024 * 1024;
export const MANAGED_PAYLOAD_LIMITS: Readonly<ManagedPayloadLimits> = Object.freeze({
  payloadBytes, reservedBytes: 4 * payloadBytes, chunkBytes: 256 * 1024,
  sessions: 8, perOwner: 2, records: 64, ttlMs: 5 * 60_000,
});
export type ManagedPayloadState = 'preparing' | 'receiving' | 'sealed' | 'reviewed' | 'applying' | 'consumed' | 'aborted';
export interface ManagedPayloadDescriptor {
  session: string; mode: 'read' | 'write'; state: ManagedPayloadState; bytes: number; offset: number;
  digest: string; expiresInMs: number; operation?: string; reason?: 'expired' | 'discarded' | 'digest_mismatch';
}
export interface ManagedPayloadChunk { offset: number; next: number; total: number; data: string; digest: string }

export interface ManagedSkillDraft { name: string; description: string; content: SkillAssetPayload }
export interface ManagedSkill extends ManagedSkillDraft { id: string; revision: number; builtin: boolean; forkedFrom?: string }
export interface ManagedSkillView { version: 1; target: ManagedPartTarget; revision: string; part: ManagedSkill | null; selected: boolean;
  consumers: Array<{ name: string; project: string; running: boolean }>; templates: string[] }
export interface ManagedSkillHeader extends Omit<ManagedSkillView, 'part'> { part: Omit<ManagedSkill, 'content'> | null; payload: ManagedPayloadDescriptor | null }
export interface LocalManagedSkillView extends ManagedSkillView { readProof: string }
export interface ManagedSkillChange { target: ManagedPartTarget; revision: string; action: ManagedPartAction; stage?: { session: string; digest: string } }
export interface LocalManagedSkillChange extends Omit<ManagedSkillChange, 'stage'> { readProof: string; draft?: ManagedSkillDraft }
export interface ManagedSkillSummary { action: ManagedPartAction; name: string; description: string; skillName: string; files: number; bytes: number; payloadHash: string; shared: boolean; stageDigest?: string }
export type ManagedSkillAdmission = HostOperationAdmission<ManagedSkillSummary>;
export type ManagedSkillReceipt = HostOperationReceipt<ManagedPartTarget, ManagedPartResult>;
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const integer = (v: unknown, max: number) => Number.isSafeInteger(v) && Number(v) >= 0 && Number(v) <= max;
/** Cheap structural bounds before main encodes a draft. Native validation still decides admission. */
export function isManagedSkillDraft(v: unknown): v is ManagedSkillDraft {
  if (!isRecord(v) || !keys(v, ['name', 'description', 'content']) || !text(v.name, 200) || typeof v.description !== 'string' || !isRecord(v.content)
    || !keys(v.content, ['skillName', 'files']) || !text(v.content.skillName, 64) || !Array.isArray(v.content.files) || v.content.files.length > MANAGED_SKILL_LIMITS.files) return false;
  let total = 0;
  for (const f of v.content.files) {
    if (!isRecord(f) || !keys(f, ['path', 'content', 'encoding', 'executable']) || !text(f.path, 200) || !text(f.content, 4 * Math.ceil(MANAGED_SKILL_LIMITS.fileBytes / 3))
      || f.encoding !== undefined && f.encoding !== 'utf8' && f.encoding !== 'base64' || f.executable !== undefined && typeof f.executable !== 'boolean') return false;
    const bytes = new TextEncoder().encode(f.content).length; total += bytes;
    if (bytes > (f.encoding === 'base64' ? 4 * Math.ceil(MANAGED_SKILL_LIMITS.fileBytes / 3) : MANAGED_SKILL_LIMITS.fileBytes)
      || total > 4 * Math.ceil(MANAGED_SKILL_LIMITS.bundleBytes / 3) + 4 * MANAGED_SKILL_LIMITS.files) return false;
  }
  return true;
}
/** The checks every staged part kind shares; `isDraft` knows the kind's own content. */
export const isLocalPartChange = (v: unknown, isDraft: (draft: unknown) => boolean): boolean => isRecord(v) && keys(v, ['target', 'revision', 'action', 'draft', 'readProof'])
  && isManagedPartTarget(v.target) && isRevision(v.revision) && isRevision(v.readProof)
  && (v.action === 'create' && !v.target.partId && isDraft(v.draft) || v.action === 'update' && !!v.target.partId && isDraft(v.draft)
    || (v.action === 'fork' || v.action === 'back_to_shared') && !!v.target.partId && v.draft === undefined);
export const isLocalManagedSkillChange = (v: unknown): v is LocalManagedSkillChange => isLocalPartChange(v, isManagedSkillDraft);
export function isManagedPayloadChunk(v: unknown): v is ManagedPayloadChunk {
  return isRecord(v) && keys(v, ['offset', 'next', 'total', 'data', 'digest']) && integer(v.total, MANAGED_PAYLOAD_LIMITS.payloadBytes)
    && integer(v.offset, Number(v.total)) && integer(v.next, Number(v.total)) && Number(v.next) >= Number(v.offset) && Number(v.next) - Number(v.offset) <= MANAGED_PAYLOAD_LIMITS.chunkBytes
    && text(v.data, 4 * Math.ceil(MANAGED_PAYLOAD_LIMITS.chunkBytes / 3)) && isRevision(v.digest);
}
export const isManagedSkillChange = (v: unknown): v is ManagedSkillChange => isRecord(v) && keys(v, ['target', 'revision', 'action', 'stage'])
  && isManagedPartTarget(v.target) && isRevision(v.revision)
  && ((v.action === 'create' && !v.target.partId || v.action === 'update' && !!v.target.partId)
    ? isRecord(v.stage) && keys(v.stage, ['session', 'digest']) && isOperationId(v.stage.session) && isRevision(v.stage.digest)
    : (v.action === 'fork' || v.action === 'back_to_shared') && !!v.target.partId && v.stage === undefined);
export function isManagedPayloadDescriptor(v: unknown): v is ManagedPayloadDescriptor {
  return isRecord(v) && keys(v, ['session', 'mode', 'state', 'bytes', 'offset', 'digest', 'expiresInMs', 'operation', 'reason']) && isOperationId(v.session)
    && (v.mode === 'read' || v.mode === 'write') && ['preparing', 'receiving', 'sealed', 'reviewed', 'applying', 'consumed', 'aborted'].includes(String(v.state))
    && integer(v.bytes, MANAGED_PAYLOAD_LIMITS.payloadBytes) && integer(v.offset, Number(v.bytes)) && isRevision(v.digest)
    && integer(v.expiresInMs, MANAGED_PAYLOAD_LIMITS.ttlMs) && (v.operation === undefined || isOperationId(v.operation))
    && (v.reason === undefined || ['expired', 'discarded', 'digest_mismatch'].includes(String(v.reason)));
}
function viewMetadata(v: Record<string, unknown>, target: ManagedPartTarget) {
  return v.version === 1 && isManagedPartTarget(v.target) && sameManagedPartTarget(v.target, target) && isRevision(v.revision) && typeof v.selected === 'boolean'
    && Array.isArray(v.consumers) && v.consumers.every(c => isRecord(c) && keys(c, ['name', 'project', 'running']) && text(c.name, 200) && text(c.project, 200) && typeof c.running === 'boolean')
    && Array.isArray(v.templates) && v.templates.every(t => text(t, 200));
}
function partMetadata(p: Record<string, unknown>, target: ManagedPartTarget) {
  return !!target.partId && p.id === target.partId && text(p.name, 200) && typeof p.description === 'string'
    && integer(p.revision, Number.MAX_SAFE_INTEGER) && Number(p.revision) > 0 && typeof p.builtin === 'boolean'
    && (p.forkedFrom === undefined || isManagedPartTarget({ ...target, partId: p.forkedFrom }));
}
export function isManagedSkillHeader(v: unknown, target: ManagedPartTarget): v is ManagedSkillHeader {
  if (!isRecord(v) || !keys(v, ['version', 'target', 'revision', 'part', 'payload', 'selected', 'consumers', 'templates']) || !viewMetadata(v, target)) return false;
  if (!target.partId) return v.part === null && v.payload === null;
  return isRecord(v.part) && keys(v.part, ['id', 'name', 'description', 'revision', 'builtin', 'forkedFrom']) && partMetadata(v.part, target)
    && isManagedPayloadDescriptor(v.payload) && v.payload.mode === 'read' && v.payload.state === 'sealed';
}
export function isManagedPartView(v: unknown, target: ManagedPartTarget, isDraft: (draft: unknown) => boolean): boolean {
  return isRecord(v) && keys(v, ['version', 'target', 'revision', 'part', 'selected', 'consumers', 'templates']) && viewMetadata(v, target)
    && (target.partId ? isRecord(v.part) && keys(v.part, ['id', 'name', 'description', 'revision', 'builtin', 'forkedFrom', 'content']) && partMetadata(v.part, target)
      && isDraft({ name: v.part.name, description: v.part.description, content: v.part.content }) : v.part === null);
}
export const isManagedSkillView = (v: unknown, target: ManagedPartTarget): v is ManagedSkillView => isManagedPartView(v, target, isManagedSkillDraft);
/** Native normalization of file flags and path order; all contents and path spellings remain literal. */
export const cleanedManagedSkillDraft = (v: ManagedSkillDraft): ManagedSkillDraft => ({ name: v.name.trim(), description: v.description.trim(), content: {
  skillName: v.content.skillName, files: v.content.files.map(f => ({ path: f.path, content: f.content, ...(f.encoding === 'base64' && { encoding: 'base64' as const }), ...(f.executable === true && { executable: true }) }))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
} });
function skillSummary(s: unknown, action: ManagedPartAction): s is ManagedSkillSummary {
  return isRecord(s) && keys(s, ['action', 'name', 'description', 'skillName', 'files', 'bytes', 'payloadHash', 'shared', 'stageDigest'])
    && s.action === action && s.shared === (action === 'update') && text(s.name, 200) && typeof s.description === 'string' && text(s.skillName, 64)
    && integer(s.files, MANAGED_SKILL_LIMITS.files) && integer(s.bytes, MANAGED_SKILL_LIMITS.bundleBytes) && isRevision(s.payloadHash)
    && (action === 'create' || action === 'update' ? isRevision(s.stageDigest) : s.stageDigest === undefined);
}
export function isManagedSkillAdmission(v: unknown, change: ManagedSkillChange): v is ManagedSkillAdmission {
  return isHostOperationAdmission(v, (s): s is ManagedSkillSummary => skillSummary(s, change.action) && s.stageDigest === change.stage?.digest);
}
export function isLocalManagedSkillAdmission(v: unknown, change: LocalManagedSkillChange): v is ManagedSkillAdmission {
  return isHostOperationAdmission(v, (s): s is ManagedSkillSummary => skillSummary(s, change.action) && (!change.draft
    || s.name === change.draft.name.trim() && s.description === change.draft.description.trim() && s.skillName === change.draft.content.skillName && s.files === change.draft.content.files.length));
}
export function isManagedSkillReceipt(v: unknown, target: ManagedPartTarget, operation: string): v is ManagedSkillReceipt {
  return isHostOperationReceipt(v, operation, MANAGED_SKILLS_PREFIX, isManagedPartTarget, (r): r is ManagedPartResult => isRecord(r)
    && keys(r, ['partId', 'complete', 'catalog', 'metadata', 'selection']) && (r.partId === undefined || isManagedPartTarget({ ...target, partId: r.partId })) && typeof r.complete === 'boolean'
    && ['committed', 'not_changed', 'unknown'].includes(String(r.catalog)) && ['saved', 'not_changed', 'unknown'].includes(String(r.metadata))
    && ['observed', 'not_requested', 'unknown', 'conflict'].includes(String(r.selection))
    && (!r.complete || !!r.partId && r.catalog !== 'unknown' && r.metadata !== 'unknown' && (r.selection === 'observed' || r.selection === 'not_requested')))
    && sameManagedPartTarget(v.subject, target) && (v.applied !== true || v.result !== undefined) && (v.applied !== false || v.result === undefined);
}
