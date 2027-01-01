import type { GroupProjectScope } from './group-project-types';
import { isGroupBoardTarget, sameGroupBoardTarget, type GroupBoardTarget } from './remote-group-board';
import { closedRecord, either, line, listOf, oneOf, optional, type Check, type Checked } from './shapes';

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
export const isGroupScopeTarget = isGroupBoardTarget;
const text = line(GROUP_SCOPE_LIMITS.textChars);
const reach = oneOf('local', 'network');
export const isGroupScopeValue: Check<GroupProjectScope> = either(
  closedRecord({ level: oneOf('app'), reach }),
  closedRecord({ level: oneOf('project'), reach, projectId: text }),
);
const isMembers = listOf(closedRecord({ address: text, name: text, projectId: optional(text) }), GROUP_SCOPE_LIMITS.members);
export const groupScopePreviewFields = { version: oneOf(1), target: isGroupScopeTarget, scope: isGroupScopeValue, leaving: isMembers, returning: isMembers };
const isPreview = closedRecord(groupScopePreviewFields);
export type GroupScopePreview = Checked<typeof isPreview>;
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
    catch { /* telemetry-exempt: a malformed percent-encoding makes the scope unparseable (null). */ return null; }
    seen.set(key, value);
  }
  const level = seen.get('level'), scopeReach = seen.get('reach'), projectId = seen.get('projectId');
  const scope: unknown = level === 'project' ? { level, reach: scopeReach, projectId }
    : seen.has('projectId') ? null : { level, reach: scopeReach };
  return isGroupScopeValue(scope) ? scope : null;
}

/** Whether a preview is about the group project and the scope that were asked for. */
export const answersGroupScope = (v: GroupScopePreview, target: GroupScopeTarget, scope?: GroupProjectScope): boolean =>
  sameGroupBoardTarget(v.target, target) && (!scope || sameGroupScopeValue(v.scope, scope));
export const isGroupScopePreview = (v: unknown, target: GroupScopeTarget, scope?: GroupProjectScope): v is GroupScopePreview =>
  isPreview(v) && answersGroupScope(v, target, scope);
