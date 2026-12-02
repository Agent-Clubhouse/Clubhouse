import type { GroupProjectDeleteImpact } from './group-project-types';
import { isGroupBoardTarget, sameGroupBoardTarget, type GroupBoardTarget } from './remote-group-board';
import { isRevision, isHostOperationAdmission, isHostOperationReceipt, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';
export const GROUP_DELETE_PREFIX = 'group_delete';
export const GROUP_DELETE_LIMITS = { responseBytes: 256 * 1024, bodyBytes: 4096, members: 1000, inFlight: 16, perAsker: 4 } as const;
export const GROUP_DELETE_STAGES = ['tombstone', 'canvases', 'guidance', 'roles', 'bindings', 'actions', 'stores'] as const;
export type GroupDeleteTarget = GroupBoardTarget;
export interface GroupDeleteSummary { version: 1; target: GroupDeleteTarget; impact: Omit<GroupProjectDeleteImpact, 'token'>; members: Array<{ address: string; name: string }> }
export interface GroupDeleteView extends GroupDeleteSummary { revision: string }
export interface LocalGroupDeleteView extends GroupDeleteView { readProof: string }
export interface GroupDeleteChange { target: GroupDeleteTarget; revision: string }
export interface LocalGroupDeleteChange extends GroupDeleteChange { readProof: string }
export interface GroupDeleteResult {
  stages: Array<{ stage: typeof GROUP_DELETE_STAGES[number]; state: 'completed' | 'unresolved' | 'not_started' }>;
  members: Array<{ address: string; binding: 'observed_unbound' | 'no_applicable_binding_on_host' | 'unresolved' }>;
}
export type GroupDeleteAdmission = HostOperationAdmission<GroupDeleteSummary>;
export type GroupDeleteReceipt = HostOperationReceipt<GroupDeleteTarget, GroupDeleteResult>;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 4096 && ![...v].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const list = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 1000 && v.every(text);
export function isGroupDeleteSummary(v: unknown, target: GroupDeleteTarget): v is GroupDeleteSummary {
  if (!object(v) || !keys(v, ['version', 'target', 'impact', 'members']) || v.version !== 1 || !isGroupBoardTarget(v.target) || !sameGroupBoardTarget(v.target, target)
    || !object(v.impact) || !keys(v.impact, ['members', 'exclusions', 'canvases', 'actions', 'grants', 'messages', 'topics', 'machines', 'incompleteWindows'])) return false;
  const impact = v.impact;
  return ['members', 'exclusions', 'canvases', 'actions', 'grants', 'machines'].every(k => list(impact[k]))
    && Number.isSafeInteger(impact.messages) && (impact.messages as number) >= 0 && Number.isSafeInteger(impact.topics) && (impact.topics as number) >= 0 && typeof impact.incompleteWindows === 'boolean'
    && Array.isArray(v.members) && v.members.length <= GROUP_DELETE_LIMITS.members && v.members.every(m => object(m) && keys(m, ['address', 'name']) && text(m.address) && text(m.name))
    && new Set(v.members.map(m => m.address)).size === v.members.length
    && JSON.stringify(v.members.map(m => `${m.name} (${m.address})`).sort()) === JSON.stringify(impact.members);
}
export function isGroupDeleteView(v: unknown, target: GroupDeleteTarget): v is GroupDeleteView {
  if (!object(v) || !keys(v, ['version', 'target', 'impact', 'members', 'revision'])) return false;
  const { revision, ...summary } = v;
  return isRevision(revision) && isGroupDeleteSummary(summary, target);
}
export function isGroupDeleteChange(v: unknown): v is GroupDeleteChange { return object(v) && keys(v, ['target', 'revision']) && isGroupBoardTarget(v.target) && isRevision(v.revision); }
export function isGroupDeleteAdmission(v: unknown, change: GroupDeleteChange): v is GroupDeleteAdmission { return isHostOperationAdmission(v, (s): s is GroupDeleteSummary => isGroupDeleteSummary(s, change.target)); }
export function isGroupDeleteReceipt(v: unknown, target: GroupDeleteTarget, operation: string, reviewed?: GroupDeleteSummary): v is GroupDeleteReceipt {
  return isHostOperationReceipt(v, operation, GROUP_DELETE_PREFIX, isGroupBoardTarget, (r): r is GroupDeleteResult => object(r) && keys(r, ['stages', 'members'])
    && Array.isArray(r.stages) && r.stages.length === GROUP_DELETE_STAGES.length && r.stages.every((s, i) => object(s) && keys(s, ['stage', 'state']) && s.stage === GROUP_DELETE_STAGES[i] && ['completed', 'unresolved', 'not_started'].includes(s.state as string))
    && Array.isArray(r.members) && r.members.length <= GROUP_DELETE_LIMITS.members && r.members.every(m => object(m) && keys(m, ['address', 'binding']) && text(m.address) && ['observed_unbound', 'no_applicable_binding_on_host', 'unresolved'].includes(m.binding as string))
    && new Set(r.members.map(m => m.address)).size === r.members.length)
    && sameGroupBoardTarget(v.subject, target)
    && (v.applied !== false || v.result === undefined)
    && (!reviewed || v.state === 'pending' || v.applied === false && v.result === undefined || !!v.result && v.result.members.length === reviewed.members.length && v.result.members.every(m => reviewed.members.some(row => row.address === m.address)))
    && (v.applied !== true || !!v.result && v.result.stages.every(s => s.state === 'completed') && v.result.members.every(m => m.binding !== 'unresolved'));
}
