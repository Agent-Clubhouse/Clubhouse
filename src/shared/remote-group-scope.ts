import type { GroupProjectMemberView, GroupProjectScope } from './group-project-types';
import { isGroupBoardTarget, sameGroupBoardTarget, type GroupBoardTarget } from './remote-group-board';

/**
 * A person on a paired computer previews a scope change of a group project held by another computer
 * (#3999). Read-only: the host runs its own scope preview and returns who would leave and who could
 * join again. Nothing is admitted, submitted or changed.
 */
export const GROUP_SCOPE_ERROR_PREFIX = 'group_scope';
export const GROUP_SCOPE_LIMITS = { queryChars: 512, responseBytes: 64 * 1024, members: 500, textChars: 500,
  /** Previews in flight for one asker, and for the host: the host-operation per-owner and host-wide caps. */
  perAsker: 8, inFlight: 64 } as const;

export type GroupScopeTarget = GroupBoardTarget;
export interface GroupScopePreview {
  version: 1;
  target: GroupScopeTarget;
  scope: GroupProjectScope;
  leaving: GroupProjectMemberView[];
  returning: GroupProjectMemberView[];
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const text = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= GROUP_SCOPE_LIMITS.textChars
  && ![...v].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
const reach = (v: unknown): v is 'local' | 'network' => v === 'local' || v === 'network';

export const isGroupScopeTarget = isGroupBoardTarget;

export function isGroupScopeValue(v: unknown): v is GroupProjectScope {
  if (!object(v) || !reach(v.reach)) return false;
  if (v.level === 'app') return keys(v, ['level', 'reach']);
  return v.level === 'project' && keys(v, ['level', 'reach', 'projectId']) && text(v.projectId);
}
export const sameGroupScopeValue = (a: GroupProjectScope, b: GroupProjectScope): boolean =>
  a.level === b.level && a.reach === b.reach && (a.level === 'app' || b.level === 'project' && a.projectId === b.projectId);

/** The query a preview travels in. Only `level`, `reach` and (for a project) `projectId`. */
export function encodeGroupScopeQuery(scope: GroupProjectScope): string {
  const params = [`level=${encodeURIComponent(scope.level)}`, `reach=${encodeURIComponent(scope.reach)}`];
  if (scope.level === 'project') params.push(`projectId=${encodeURIComponent(scope.projectId)}`);
  return params.join('&');
}

/** Strict and bounded: an unknown, empty, repeated or undecodable key refuses the whole query. */
export function decodeGroupScopeQuery(query: string): GroupProjectScope | null {
  if (typeof query !== 'string' || query.length < 1 || query.length > GROUP_SCOPE_LIMITS.queryChars) return null;
  const seen = new Map<string, string>();
  for (const part of query.split('&')) {
    const eq = part.indexOf('=');
    if (eq < 1) return null;
    const key = part.slice(0, eq);
    if (key !== 'level' && key !== 'reach' && key !== 'projectId') return null;
    if (seen.has(key)) return null;
    let value: string;
    try { value = decodeURIComponent(part.slice(eq + 1)); }
    catch { return null; }
    seen.set(key, value);
  }
  const level = seen.get('level'), scopeReach = seen.get('reach'), projectId = seen.get('projectId');
  const scope: unknown = level === 'project' ? { level, reach: scopeReach, projectId }
    : seen.has('projectId') ? null : { level, reach: scopeReach };
  return isGroupScopeValue(scope) ? scope : null;
}

function isMemberList(v: unknown): v is GroupProjectMemberView[] {
  return Array.isArray(v) && v.length <= GROUP_SCOPE_LIMITS.members && v.every(m => object(m) && keys(m, ['address', 'name', 'projectId'])
    && text(m.address) && text(m.name) && (m.projectId === undefined || text(m.projectId)));
}

export function isGroupScopePreview(v: unknown, target: GroupScopeTarget, scope?: GroupProjectScope): v is GroupScopePreview {
  return object(v) && keys(v, ['version', 'target', 'scope', 'leaving', 'returning']) && v.version === 1
    && isGroupScopeTarget(v.target) && sameGroupBoardTarget(v.target, target) && isGroupScopeValue(v.scope)
    && (!scope || sameGroupScopeValue(v.scope, scope)) && isMemberList(v.leaving) && isMemberList(v.returning);
}
