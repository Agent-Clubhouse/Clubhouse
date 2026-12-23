import { bringsContent, isActionOn, isViewOf, managedPartReceiptCheck, partChangeFields, partFields, partViewFields, partWords,
  type ManagedPartAction, type ManagedPartReceipt, type ManagedPartTarget } from './remote-managed-parts';
import { isRevision, isOperationId, isHostOperationAdmission, type HostOperationAdmission } from './remote-host-operation';
import { closedRecord, isBoolean, listOf, nullable, oneOf, oneOfText, optional, text, whole, type Checked } from './shapes';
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
const isState = oneOfText('preparing', 'receiving', 'sealed', 'reviewed', 'applying', 'consumed', 'aborted');
export type ManagedPayloadState = Checked<typeof isState>;
const isDescriptor = closedRecord({
  session: isOperationId, mode: oneOf('read', 'write'), state: isState, bytes: whole(0, payloadBytes), offset: whole(0),
  digest: isRevision, expiresInMs: whole(0, MANAGED_PAYLOAD_LIMITS.ttlMs), operation: optional(isOperationId), reason: optional(oneOfText('expired', 'discarded', 'digest_mismatch')),
});
export type ManagedPayloadDescriptor = Checked<typeof isDescriptor>;
export const isManagedPayloadDescriptor = (v: unknown): v is ManagedPayloadDescriptor => isDescriptor(v) && v.offset <= v.bytes;
const base64Chars = (bytes: number) => 4 * Math.ceil(bytes / 3);
const isChunk = closedRecord({ offset: whole(0), next: whole(0), total: whole(0, payloadBytes), data: text(base64Chars(MANAGED_PAYLOAD_LIMITS.chunkBytes)), digest: isRevision });
export type ManagedPayloadChunk = Checked<typeof isChunk>;
export const isManagedPayloadChunk = (v: unknown): v is ManagedPayloadChunk =>
  isChunk(v) && v.offset <= v.next && v.next <= v.total && v.next - v.offset <= MANAGED_PAYLOAD_LIMITS.chunkBytes;

const isBundle = closedRecord({
  skillName: text(64),
  files: listOf(closedRecord({
    path: text(200), content: text(base64Chars(MANAGED_SKILL_LIMITS.fileBytes)), encoding: optional(oneOf('utf8', 'base64')), executable: optional(isBoolean),
  }), MANAGED_SKILL_LIMITS.files),
});
/** Cheap structural bounds before main encodes a draft. Native validation still decides admission. */
function isSkillContent(v: unknown): v is Checked<typeof isBundle> {
  // A list with a hole in it passes the check of its items.
  if (!isBundle(v) || v.files.includes(undefined)) return false;
  const sizes = v.files.map((f) => new TextEncoder().encode(f.content).length);
  return v.files.every((f, i) => sizes[i] <= (f.encoding === 'base64' ? base64Chars(MANAGED_SKILL_LIMITS.fileBytes) : MANAGED_SKILL_LIMITS.fileBytes))
    && sizes.reduce((sum, size) => sum + size, 0) <= base64Chars(MANAGED_SKILL_LIMITS.bundleBytes) + 4 * MANAGED_SKILL_LIMITS.files;
}
export const isManagedSkillDraft = closedRecord({ ...partWords, content: isSkillContent });
export type ManagedSkillDraft = Checked<typeof isManagedSkillDraft>;
const isSkillView = closedRecord({ ...partViewFields, part: nullable(closedRecord({ ...partFields, content: isSkillContent })) });
export type ManagedSkillView = Checked<typeof isSkillView>;
export interface LocalManagedSkillView extends ManagedSkillView { readProof: string }
export const isManagedSkillView = (v: unknown, target: ManagedPartTarget): v is ManagedSkillView => isSkillView(v) && isViewOf(v, target);
const isHeader = closedRecord({ ...partViewFields, part: nullable(closedRecord(partFields)), payload: nullable(isManagedPayloadDescriptor) });
export type ManagedSkillHeader = Checked<typeof isHeader>;
export const isManagedSkillHeader = (v: unknown, target: ManagedPartTarget): v is ManagedSkillHeader => isHeader(v) && isViewOf(v, target)
  && (target.partId ? v.payload?.mode === 'read' && v.payload.state === 'sealed' : v.payload === null);

const isSkillChange = closedRecord({ ...partChangeFields, stage: optional(closedRecord({ session: isOperationId, digest: isRevision })) });
export type ManagedSkillChange = Checked<typeof isSkillChange>;
export const isManagedSkillChange = (v: unknown): v is ManagedSkillChange => isSkillChange(v) && isActionOn(v, v.stage);
const isLocalSkillChange = closedRecord({ ...partChangeFields, draft: optional(isManagedSkillDraft), readProof: isRevision });
export type LocalManagedSkillChange = Checked<typeof isLocalSkillChange>;
export const isLocalManagedSkillChange = (v: unknown): v is LocalManagedSkillChange => isLocalSkillChange(v) && isActionOn(v, v.draft);
/** Native normalization of file flags and path order; all contents and path spellings remain literal. */
export const cleanedManagedSkillDraft = (v: ManagedSkillDraft): ManagedSkillDraft => ({ name: v.name.trim(), description: v.description.trim(), content: {
  skillName: v.content.skillName, files: v.content.files.map(f => ({ path: f.path, content: f.content, ...(f.encoding === 'base64' && { encoding: 'base64' as const }), ...(f.executable === true && { executable: true }) }))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
} });
/** What a review shows of any staged part, beside its content. */
export const stagedSummaryFields = { ...partWords, action: partChangeFields.action, payloadHash: isRevision, shared: isBoolean, stageDigest: optional(isRevision) };
export const isSummaryOf = (s: { action: ManagedPartAction; shared: boolean; stageDigest?: string }, action: ManagedPartAction): boolean =>
  s.action === action && s.shared === (action === 'update') && bringsContent(action) === (s.stageDigest !== undefined);
const isSkillSummary = closedRecord({ ...stagedSummaryFields, skillName: text(64), files: whole(0, MANAGED_SKILL_LIMITS.files), bytes: whole(0, MANAGED_SKILL_LIMITS.bundleBytes) });
export type ManagedSkillSummary = Checked<typeof isSkillSummary>;
export type ManagedSkillAdmission = HostOperationAdmission<ManagedSkillSummary>;
export type ManagedSkillReceipt = ManagedPartReceipt;
export const isManagedSkillAdmission = (v: unknown, change: ManagedSkillChange): v is ManagedSkillAdmission =>
  isHostOperationAdmission(v, isSkillSummary) && isSummaryOf(v.summary, change.action) && v.summary.stageDigest === change.stage?.digest;
export const isLocalManagedSkillAdmission = (v: unknown, change: LocalManagedSkillChange): v is ManagedSkillAdmission =>
  isHostOperationAdmission(v, isSkillSummary) && isSummaryOf(v.summary, change.action) && (!change.draft
    || v.summary.name === change.draft.name.trim() && v.summary.description === change.draft.description.trim()
      && v.summary.skillName === change.draft.content.skillName && v.summary.files === change.draft.content.files.length);
export const isManagedSkillReceipt = managedPartReceiptCheck(MANAGED_SKILLS_PREFIX);
