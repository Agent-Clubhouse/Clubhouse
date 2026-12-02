import type { GroupProjectRolesView } from './group-project-types';
import { isRevision, isOperationId } from './remote-host-operation';

export const HUMAN_GROUP_ROLES_CAPABILITY = 'human-group-roles-v1';
export const HUMAN_GROUP_ROLES_LIMITS = { bodyBytes: 4096, responseBytes: 256 * 1024, records: 64, perOwner: 8, receiptMs: 900_000 } as const;
export type HumanRole = 'lead' | 'admin';
export type HumanRoleMode = 'allow' | 'ask' | 'off';
export interface HumanGroupRolesView extends GroupProjectRolesView {
  version: 1; capability: typeof HUMAN_GROUP_ROLES_CAPABILITY; revision: string;
}
export interface HumanGroupRoleChange {
  version: 1; operation: string; groupProjectId: string; agentId: string; role: HumanRole; mode: HumanRoleMode; revision: string;
}
export interface HumanGroupRoleAck { version: 1; operation: string; state: 'submitted' }
export interface HumanGroupRoleOutcome {
  version: 1; operation: string; change: HumanGroupRoleChange;
  state: 'pending' | 'settled'; applied: boolean | null; error?: string;
  observed?: { lead: HumanRoleMode; admin: HumanRoleMode; revision: string };
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const text = (v: unknown): v is string => typeof v === 'string' && !!v && v.length <= 256 && [...v].every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127);
export const isHumanRoleMode = (v: unknown): v is HumanRoleMode => v === 'allow' || v === 'ask' || v === 'off';
export function isHumanGroupRoleChange(v: unknown): v is HumanGroupRoleChange {
  return object(v) && keys(v, ['version', 'operation', 'groupProjectId', 'agentId', 'role', 'mode', 'revision']) && v.version === 1
    && isOperationId(v.operation) && text(v.groupProjectId) && text(v.agentId) && (v.role === 'lead' || v.role === 'admin') && isHumanRoleMode(v.mode) && isRevision(v.revision);
}
export function isHumanGroupRolesView(v: unknown, id: string): v is HumanGroupRolesView {
  return object(v) && keys(v, ['version', 'capability', 'revision', 'groupProjectId', 'own', 'holders']) && v.version === 1
    && v.capability === HUMAN_GROUP_ROLES_CAPABILITY && isRevision(v.revision) && v.groupProjectId === id
    && object(v.own) && keys(v.own, ['deliver', 'wake', 'actions']) && Object.values(v.own).length === 3 && Object.values(v.own).every(mode => mode === 'allow' || mode === 'off')
    && Array.isArray(v.holders) && v.holders.length <= 1000 && v.holders.every(h => object(h) && keys(h, ['agentId', 'lead', 'admin']) && text(h.agentId) && isHumanRoleMode(h.lead) && isHumanRoleMode(h.admin))
    && new Set(v.holders.map(h => h.agentId)).size === v.holders.length;
}
export function isHumanGroupRoleOutcome(v: unknown, change: HumanGroupRoleChange): v is HumanGroupRoleOutcome {
  return object(v) && keys(v, ['version', 'operation', 'change', 'state', 'applied', 'error', 'observed']) && v.version === 1 && v.operation === change.operation
    && isHumanGroupRoleChange(v.change) && (Object.keys(change) as Array<keyof HumanGroupRoleChange>).every(k => (v.change as HumanGroupRoleChange)[k] === change[k])
    && (v.state === 'pending' || v.state === 'settled') && (v.applied === true || v.applied === false || v.applied === null)
    && (v.error === undefined || typeof v.error === 'string' && /^group_roles_[a-z_]+$/.test(v.error))
    && (v.observed === undefined || object(v.observed) && keys(v.observed, ['lead', 'admin', 'revision']) && isHumanRoleMode(v.observed.lead) && isHumanRoleMode(v.observed.admin) && text(v.observed.revision))
    && (v.applied !== true || v.state === 'settled' && object(v.observed) && v.observed[change.role] === change.mode);
}

/** A lost submit reply is recovered only by the original operation's GET. Never resubmit or infer a role. */
export async function finishHumanGroupRoleChange(change: HumanGroupRoleChange, submit: () => Promise<unknown>, outcome: () => Promise<unknown>, read: () => Promise<unknown>): Promise<HumanGroupRolesView> {
  try {
    const ack = await submit();
    if (!object(ack) || !keys(ack, ['version', 'operation', 'state']) || ack.version !== 1 || ack.operation !== change.operation || ack.state !== 'submitted') throw new Error('group_roles_invalid_ack');
  } catch { /* The original GET can recover an accepted write; it never applies another one. */ }
  const result = await outcome();
  if (!isHumanGroupRoleOutcome(result, change)) throw new Error('group_roles_invalid_outcome');
  if (result.state !== 'settled' || result.applied !== true) throw new Error(result.error ?? 'group_roles_outcome_unknown');
  const view = await read();
  if (!isHumanGroupRolesView(view, change.groupProjectId)) throw new Error('group_roles_invalid_view');
  return view;
}
