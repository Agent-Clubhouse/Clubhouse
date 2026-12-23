/** Instruction-block slice. Skills/MCP use a later staged-transport extension, not a smaller content cap. */
import { projectAgentFields, sameAgentFileTarget } from './remote-agent-file';
import { isRevision, isHostOperationAdmission, isHostOperationReceipt, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';
import { closedRecord, isBoolean, isString, listOf, matching, nullable, oneOf, oneOfText, optional, text, whole, type Checked } from './shapes';
export const MANAGED_PARTS_PREFIX = 'managed_parts';
export const MANAGED_PARTS_LIMITS = { blockBytes: 1024 * 1024, encodedBytes: 8 * 1024 * 1024 - 64 * 1024 } as const;
const isPartId = matching(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const isManagedPartTarget = closedRecord({ ...projectAgentFields, partId: optional(isPartId) });
export type ManagedPartTarget = Checked<typeof isManagedPartTarget>;
export const sameManagedPartTarget = (a: ManagedPartTarget, b: ManagedPartTarget) => sameAgentFileTarget(a, b) && a.partId === b.partId;
const isAction = oneOf('create', 'update', 'fork', 'back_to_shared');
export type ManagedPartAction = Checked<typeof isAction>;

/** What blocks, skills and MCP servers share. They differ only in their content. */
export const partWords = { name: text(200), description: isString };
export const partFields = { id: isPartId, revision: whole(1), builtin: isBoolean, forkedFrom: optional(isPartId), ...partWords };
export const partViewFields = {
  version: oneOf(1), target: isManagedPartTarget, revision: isRevision, selected: isBoolean,
  consumers: listOf(closedRecord({ name: text(200), project: text(200), running: isBoolean })), templates: listOf(text(200)),
};
export const partChangeFields = { target: isManagedPartTarget, revision: isRevision, action: isAction };
/** Shows the part asked for, or none where a new one is being made. */
export const isViewOf = (view: { target: ManagedPartTarget; part: { id: string } | null }, target: ManagedPartTarget): boolean =>
  sameManagedPartTarget(view.target, target) && (target.partId ? view.part?.id === target.partId : view.part === null);
export const bringsContent = (action: ManagedPartAction): boolean => action === 'create' || action === 'update';
/** Only a new part has no id yet, and only a new or edited one brings content. */
export const isActionOn = ({ target, action }: { target: ManagedPartTarget; action: ManagedPartAction }, content: unknown): boolean =>
  (action === 'create') === !target.partId && bringsContent(action) === (content !== undefined);

// Account for the JSON body string inside the existing reverse control frame as well as direct HTTP.
const fits = (v: unknown) => new TextEncoder().encode(JSON.stringify({ body: JSON.stringify(v) })).length <= MANAGED_PARTS_LIMITS.encodedBytes;
export const isManagedBlockText = (v: unknown): v is string => isString(v) && new TextEncoder().encode(v).length <= MANAGED_PARTS_LIMITS.blockBytes;
export const isManagedBlockDraft = closedRecord({ ...partWords, content: isManagedBlockText });
export type ManagedBlockDraft = Checked<typeof isManagedBlockDraft>;
const isBlock = closedRecord({ ...partFields, content: isManagedBlockText });
export type ManagedBlock = Checked<typeof isBlock>;
const isView = closedRecord({ ...partViewFields, part: nullable(isBlock) });
export type ManagedPartView = Checked<typeof isView>;
export interface LocalManagedPartView extends ManagedPartView { readProof: string }
export const isManagedPartView = (v: unknown, target: ManagedPartTarget): v is ManagedPartView => isView(v) && isViewOf(v, target) && fits(v);
const isChange = closedRecord({ ...partChangeFields, draft: optional(isManagedBlockDraft) });
export type ManagedPartChange = Checked<typeof isChange>;
export interface LocalManagedPartChange extends ManagedPartChange { readProof: string }
export const isManagedPartChange = (v: unknown): v is ManagedPartChange => isChange(v) && isActionOn(v, v.draft) && fits(v);
export const cleanedManagedBlock = (v: ManagedBlockDraft): ManagedBlockDraft => ({ name: v.name.trim(), description: v.description.trim(), content: v.content });
const isSummary = closedRecord({ action: isAction, draft: isManagedBlockDraft, shared: isBoolean });
export type ManagedPartSummary = Checked<typeof isSummary>;
export type ManagedPartAdmission = HostOperationAdmission<ManagedPartSummary>;
export const isManagedPartAdmission = (v: unknown, change: ManagedPartChange): v is ManagedPartAdmission => isHostOperationAdmission(v, (s): s is ManagedPartSummary =>
  isSummary(s) && s.action === change.action && s.shared === (change.action === 'update')
    && (!change.draft || JSON.stringify(s.draft) === JSON.stringify(cleanedManagedBlock(change.draft))) && fits(s));
const isResult = closedRecord({
  partId: optional(isPartId), complete: isBoolean, catalog: oneOfText('committed', 'not_changed', 'unknown'), metadata: oneOfText('saved', 'not_changed', 'unknown'),
  selection: oneOfText('observed', 'not_requested', 'unknown', 'conflict'),
});
export type ManagedPartResult = Checked<typeof isResult>;
export type ManagedPartReceipt = HostOperationReceipt<ManagedPartTarget, ManagedPartResult>;
/** Checks a receipt for a change to an instruction block, skill or MCP server; only the prefix of its error codes differs. */
export const managedPartReceiptCheck = (prefix: string) => (v: unknown, target: ManagedPartTarget, operation: string): v is ManagedPartReceipt =>
  isHostOperationReceipt(v, operation, prefix, isManagedPartTarget, (r): r is ManagedPartResult => isResult(r)
    && (!r.complete || !!r.partId && r.catalog !== 'unknown' && r.metadata !== 'unknown' && (r.selection === 'observed' || r.selection === 'not_requested')))
    && sameManagedPartTarget(v.subject, target) && (v.applied !== true || v.result !== undefined) && (v.applied !== false || v.result === undefined);
export const isManagedPartReceipt = managedPartReceiptCheck(MANAGED_PARTS_PREFIX);
