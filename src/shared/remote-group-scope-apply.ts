import type { GroupProjectScope } from './group-project-types';
import { answersGroupScope, groupScopePreviewFields, isGroupScopePreview, isGroupScopeTarget, isGroupScopeValue, GROUP_SCOPE_LIMITS, type GroupScopePreview, type GroupScopeTarget } from './remote-group-scope';
import { sameGroupBoardTarget } from './remote-group-board';
import { isHostOperationAdmission, isHostOperationReceipt, isRevision, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';
import { allDifferent, closedRecord, either, isBoolean, line, listOf, oneOf, optional, type Check, type Checked } from './shapes';

export const GROUP_SCOPE_APPLY_PREFIX = 'group_scope_apply';
export const GROUP_SCOPE_APPLY_LIMITS = { ...GROUP_SCOPE_LIMITS, responseBytes: 256 * 1024, bodyBytes: 4096 } as const;
const text = line(GROUP_SCOPE_APPLY_LIMITS.textChars);
const isView = closedRecord({
  ...groupScopePreviewFields, revision: isRevision, saved: isGroupScopeValue, projects: listOf(closedRecord({ id: text, name: text }), 500),
  options: closedRecord({ network: closedRecord({ available: isBoolean, reason: optional(text) }) }),
});
export type GroupScopeApplyView = Checked<typeof isView>;
export const isGroupScopeApplyChange = closedRecord({ target: isGroupScopeTarget, revision: isRevision, scope: isGroupScopeValue });
export type GroupScopeApplyChange = Checked<typeof isGroupScopeApplyChange>;
export interface LocalGroupScopeApplyView extends GroupScopeApplyView { readProof: string }
export interface LocalGroupScopeApplyChange extends GroupScopeApplyChange { readProof: string }
export type GroupScopeApplySummary = GroupScopePreview;
export interface GroupScopeMemberOutcome {
  address: string;
  kind: 'leaving' | 'returning';
  membership: 'saved' | 'unresolved';
  binding: 'observed_unbound' | 'no_applicable_binding' | 'unresolved' | 'not_applicable';
}
export interface GroupScopeApplyResult { members: GroupScopeMemberOutcome[] }
export type GroupScopeApplyAdmission = HostOperationAdmission<GroupScopeApplySummary>;
export type GroupScopeApplyReceipt = HostOperationReceipt<GroupScopeTarget, GroupScopeApplyResult>;
const membersDiffer = (v: GroupScopePreview): boolean => allDifferent([...v.leaving, ...v.returning], (m) => m.address);
export const isGroupScopeApplySummary = (v: unknown, target: GroupScopeTarget, scope: GroupProjectScope): v is GroupScopeApplySummary =>
  isGroupScopePreview(v, target, scope) && membersDiffer(v);
export const isGroupScopeApplyView = (v: unknown, target: GroupScopeTarget, scope: GroupProjectScope): v is GroupScopeApplyView =>
  isView(v) && answersGroupScope(v, target, scope) && membersDiffer(v) && allDifferent(v.projects, (p) => p.id);
export function isGroupScopeApplyAdmission(v: unknown, change: GroupScopeApplyChange): v is GroupScopeApplyAdmission {
  return isHostOperationAdmission(v, (s): s is GroupScopeApplySummary => isGroupScopeApplySummary(s, change.target, change.scope));
}
const outcome = { address: text, membership: oneOf('saved', 'unresolved') };
const isOutcome: Check<GroupScopeMemberOutcome> = either(
  closedRecord({ ...outcome, kind: oneOf('leaving'), binding: oneOf('observed_unbound', 'no_applicable_binding', 'unresolved') }),
  closedRecord({ ...outcome, kind: oneOf('returning'), binding: oneOf('not_applicable') }),
);
const isOutcomes = closedRecord({ members: listOf(isOutcome, 1000) });
const isResult = (r: unknown): r is GroupScopeApplyResult => isOutcomes(r) && allDifferent(r.members, (m) => m.address);
export function isGroupScopeApplyReceipt(v: unknown, target: GroupScopeTarget, operation: string, reviewed?: GroupScopeApplySummary): v is GroupScopeApplyReceipt {
  return isHostOperationReceipt(v, operation, GROUP_SCOPE_APPLY_PREFIX, isGroupScopeTarget, isResult) && sameGroupBoardTarget(v.subject, target)
    && (!reviewed || v.state === 'pending' || v.applied === false && v.result === undefined || !!v.result
      && v.result.members.length === reviewed.leaving.length + reviewed.returning.length
      && v.result.members.every(m => (m.kind === 'leaving' ? reviewed.leaving : reviewed.returning).some(row => row.address === m.address)))
    && (v.applied !== true || !!v.result && v.result.members.every(m => m.membership === 'saved' && m.binding !== 'unresolved'));
}
