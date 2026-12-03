import { GROUP_PROJECT_NAME_MAX } from './group-project-network';
import type { GroupProjectScope, GroupProjectMembershipOptions } from './group-project-types';

export const MOBILE_GROUP_CREATE_CAPABILITY = 'human-group-create-v1';
export interface MobileGroupCreateInput { name: string; scope: GroupProjectScope; membership?: GroupProjectMembershipOptions }
export interface MobileGroupCreateResult { version: 1; groupProjectId: string; name: string; scope: GroupProjectScope }
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 256 && [...v].every(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127);
/** The phone names only a registered project id; paths, host selectors and metadata never cross this boundary. */
export function isMobileGroupCreateInput(v: unknown): v is MobileGroupCreateInput {
  if (!object(v) || !keys(v, ['name', 'scope', 'membership']) || !text(v.name) || v.name.trim().length > GROUP_PROJECT_NAME_MAX || !object(v.scope)) return false;
  const scope = v.scope;
  if (!keys(scope, ['level', 'reach', 'projectId']) || !['local', 'network'].includes(scope.reach as string)
    || !(scope.level === 'app' && scope.projectId === undefined || scope.level === 'project' && text(scope.projectId))) return false;
  const m = v.membership;
  return m === undefined || object(m) && keys(m, ['autoJoin', 'includeLinkedComputers', 'excluded'])
    && typeof m.autoJoin === 'boolean' && typeof m.includeLinkedComputers === 'boolean'
    && (m.excluded === undefined || Array.isArray(m.excluded) && m.excluded.length <= 500 && m.excluded.every(text));
}
