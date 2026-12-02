import type { GroupProjectScope, GroupProjectScopeOptions } from './group-project-types';
import { isGroupScopePreview, isGroupScopeTarget, isGroupScopeValue, GROUP_SCOPE_LIMITS, type GroupScopePreview, type GroupScopeTarget } from './remote-group-scope';
import { sameGroupBoardTarget } from './remote-group-board';
import { isHostOperationAdmission, isHostOperationReceipt, isRevision, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';

export const GROUP_SCOPE_APPLY_PREFIX = 'group_scope_apply';
export const GROUP_SCOPE_APPLY_LIMITS = { ...GROUP_SCOPE_LIMITS, responseBytes: 256 * 1024, bodyBytes: 4096 } as const;
export interface GroupScopeApplyView extends GroupScopePreview {
  revision: string;
  saved: GroupProjectScope;
  projects: Array<{ id: string; name: string }>;
  options: GroupProjectScopeOptions;
}
export interface GroupScopeApplyChange { target: GroupScopeTarget; revision: string; scope: GroupProjectScope }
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
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= GROUP_SCOPE_APPLY_LIMITS.textChars
  && ![...v].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
export const isGroupScopeApplySummary = (v: unknown, target: GroupScopeTarget, scope: GroupProjectScope): v is GroupScopeApplySummary => isGroupScopePreview(v, target, scope)
  && new Set([...v.leaving, ...v.returning].map(m => m.address)).size === v.leaving.length + v.returning.length;
export function isGroupScopeApplyView(v: unknown, target: GroupScopeTarget, scope: GroupProjectScope): v is GroupScopeApplyView {
  if (!object(v) || !keys(v, ['version', 'target', 'scope', 'leaving', 'returning', 'revision', 'saved', 'projects', 'options'])) return false;
  const { revision, saved, projects, options, ...preview } = v;
  return isGroupScopeApplySummary(preview, target, scope) && isRevision(revision) && isGroupScopeValue(saved)
    && Array.isArray(projects) && projects.length <= 500 && projects.every(p => object(p) && keys(p, ['id', 'name']) && text(p.id) && text(p.name))
    && new Set(projects.map(p => p.id)).size === projects.length && object(options) && keys(options, ['network']) && object(options.network)
    && keys(options.network, ['available', 'reason']) && typeof options.network.available === 'boolean'
    && (options.network.reason === undefined || text(options.network.reason));
}
export function isGroupScopeApplyChange(v: unknown): v is GroupScopeApplyChange {
  return object(v) && keys(v, ['target', 'revision', 'scope']) && isGroupScopeTarget(v.target) && isRevision(v.revision) && isGroupScopeValue(v.scope);
}
export function isGroupScopeApplyAdmission(v: unknown, change: GroupScopeApplyChange): v is GroupScopeApplyAdmission {
  return isHostOperationAdmission(v, (s): s is GroupScopeApplySummary => isGroupScopeApplySummary(s, change.target, change.scope));
}
export function isGroupScopeApplyReceipt(v: unknown, target: GroupScopeTarget, operation: string, reviewed?: GroupScopeApplySummary): v is GroupScopeApplyReceipt {
  return isHostOperationReceipt(v, operation, GROUP_SCOPE_APPLY_PREFIX, isGroupScopeTarget, (r): r is GroupScopeApplyResult => object(r) && keys(r, ['members'])
    && Array.isArray(r.members) && r.members.length <= 1000 && r.members.every(m => object(m) && keys(m, ['address', 'kind', 'membership', 'binding'])
      && text(m.address) && (m.kind === 'leaving' || m.kind === 'returning') && (m.membership === 'saved' || m.membership === 'unresolved')
      && (m.kind === 'returning' ? m.binding === 'not_applicable' : ['observed_unbound', 'no_applicable_binding', 'unresolved'].includes(m.binding as string)))
    && new Set(r.members.map(m => m.address)).size === r.members.length) && sameGroupBoardTarget(v.subject, target)
    && (!reviewed || v.state === 'pending' || v.applied === false && v.result === undefined || !!v.result
      && v.result.members.length === reviewed.leaving.length + reviewed.returning.length
      && v.result.members.every(m => (m.kind === 'leaving' ? reviewed.leaving : reviewed.returning).some(row => row.address === m.address)))
    && (v.applied !== true || !!v.result && v.result.members.every(m => m.membership === 'saved' && m.binding !== 'unresolved'));
}
