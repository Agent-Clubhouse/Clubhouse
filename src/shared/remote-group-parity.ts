/**
 * Shared route paths, validators and response shapes for group-project
 * remote parity (#4677).
 */
import type {
  AutoJoinPreview,
  GroupProject,
  GroupProjectCoverage,
  GroupProjectMembershipOptions,
  GroupProjectMembershipView,
  GroupProjectOperations,
  GroupProjectRolesView,
  GroupProjectScope,
  GroupProjectScopeOptions,
} from './group-project-types';
import type { GroupProjectRosterView } from './group-project-roster';

export const GROUP_PARITY_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const GROUP_PARITY_MAX_LIST_LIMIT = 200;
export const GROUP_PARITY_MAX_EXCLUDED = 500;
export const GROUP_PARITY_MAX_MESSAGE_BYTES = 128 * 1024;
/** Body cap for inject-message covering worst-case 6x JSON escaping of GROUP_PARITY_MAX_MESSAGE_BYTES plus envelope headroom. */
export const GROUP_PARITY_INJECT_BODY_MAX_BYTES = 1024 * 1024;

export type GroupParityOwnGrant = 'deliver' | 'wake' | 'actions';
export type GroupParityOwnGrantMode = 'allow' | 'off';

export function isGroupParityOwnGrant(value: unknown): value is GroupParityOwnGrant {
  return value === 'deliver' || value === 'wake' || value === 'actions';
}

export function isGroupParityOwnGrantMode(value: unknown): value is GroupParityOwnGrantMode {
  return value === 'allow' || value === 'off';
}

const GROUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function isValidGroupParityId(value: unknown): value is string {
  return typeof value === 'string' && GROUP_ID_RE.test(value) && !value.includes('..') && !PROTOTYPE_KEYS.has(value);
}

export function isValidGroupScopeInput(value: unknown): value is GroupProjectScope {
  if (!isRecord(value)) return false;
  if (value.reach !== 'local' && value.reach !== 'network') return false;
  if (value.level === 'app') return Object.keys(value).every((k) => k === 'level' || k === 'reach');
  if (value.level === 'project') {
    return Object.keys(value).every((k) => k === 'level' || k === 'reach' || k === 'projectId')
      && isValidGroupParityId(value.projectId);
  }
  return false;
}

export function isValidGroupMembershipOptionsInput(value: unknown): value is GroupProjectMembershipOptions {
  if (!isRecord(value)) return false;
  if (Object.keys(value).some((k) => !['autoJoin', 'includeLinkedComputers', 'excluded'].includes(k))) return false;
  if (typeof value.autoJoin !== 'boolean' || typeof value.includeLinkedComputers !== 'boolean') return false;
  if (value.excluded !== undefined) {
    if (!Array.isArray(value.excluded) || value.excluded.length > GROUP_PARITY_MAX_EXCLUDED) return false;
    if (value.excluded.some((a) => typeof a !== 'string' || !a.trim() || a.length > 256)) return false;
  }
  return true;
}

export interface RemoteGroupListResponse {
  projects: GroupProject[];
  total: number;
  offset: number;
  next: number | null;
}
export interface RemoteGroupHostViewResponse { project: GroupProject }
export interface RemoteGroupScopeOptionsResponse { options: GroupProjectScopeOptions }
export interface RemoteGroupOperationsResponse { operations: GroupProjectOperations }
export interface RemoteGroupRetentionConfigResponse { maxPerTopic: number; maxTotal: number }
export interface RemoteGroupEstimateTrimResponse { wouldRemove: number }
export interface RemoteGroupMembersResponse { membership: GroupProjectMembershipView }
export interface RemoteGroupPreviewAutoJoinResponse { preview: AutoJoinPreview }
export interface RemoteGroupCoverageResponse {
  coverage: GroupProjectCoverage[];
  total: number;
  offset: number;
  next: number | null;
}
export interface RemoteGroupRosterResponse { roster: GroupProjectRosterView }
export interface RemoteGroupDismissRefusalsResponse { dismissed: true }
export interface RemoteGroupSaveRetentionResponse { saved: true; trimmed: number }
export interface RemoteGroupInjectMessageResponse { injected: true }
export interface RemoteGroupAnswerAutoJoinOfferResponse { membership: GroupProjectMembershipView }
export interface RemoteGroupSetOwnGrantResponse { roles: GroupProjectRolesView }

export const GROUP_PARITY_SCOPE_OPTIONS_PATH = '/api/v1/group-projects/scope-options';
export const GROUP_PARITY_PREVIEW_AUTO_JOIN_PATH = '/api/v1/group-projects/preview-auto-join';
export const GROUP_PARITY_INJECT_MESSAGE_PATH = '/api/v1/group-projects/inject-message';

export function groupParityListPath(options?: { offset?: number; limit?: number }): string {
  const qs = new URLSearchParams();
  if (options?.offset !== undefined) qs.set('offset', String(options.offset));
  if (options?.limit !== undefined) qs.set('limit', String(options.limit));
  const query = qs.toString();
  return `/api/v1/group-projects/host-views${query ? `?${query}` : ''}`;
}
export function groupParityHostViewPath(id: string): string {
  return `/api/v1/group-projects/${encodeURIComponent(id)}/host-view`;
}
export function groupParityOperationsPath(id: string): string {
  return `/api/v1/group-projects/${encodeURIComponent(id)}/operations`;
}
export function groupParityRetentionPath(id: string): string {
  return `/api/v1/group-projects/${encodeURIComponent(id)}/retention`;
}
export function groupParityEstimateTrimPath(id: string, maxPerTopic: number, maxTotal: number): string {
  return `/api/v1/group-projects/${encodeURIComponent(id)}/estimate-trim?maxPerTopic=${encodeURIComponent(String(maxPerTopic))}&maxTotal=${encodeURIComponent(String(maxTotal))}`;
}
export function groupParityMembersPath(id: string): string {
  return `/api/v1/group-projects/${encodeURIComponent(id)}/membership`;
}
export function groupParityCoveragePath(options?: { groupProjectId?: string; offset?: number; limit?: number }): string {
  const qs = new URLSearchParams();
  if (options?.groupProjectId !== undefined) qs.set('groupProjectId', options.groupProjectId);
  if (options?.offset !== undefined) qs.set('offset', String(options.offset));
  if (options?.limit !== undefined) qs.set('limit', String(options.limit));
  const query = qs.toString();
  return `/api/v1/group-projects/coverage${query ? `?${query}` : ''}`;
}
export function groupParityRosterPath(id: string): string {
  return `/api/v1/group-projects/${encodeURIComponent(id)}/roster`;
}
export function groupParityDismissRefusalsPath(id: string): string {
  return `/api/v1/group-projects/${encodeURIComponent(id)}/dismiss-refusals`;
}
export function groupParityAutoJoinOfferPath(id: string): string {
  return `/api/v1/group-projects/${encodeURIComponent(id)}/auto-join-offer`;
}
export function groupParityOwnGrantsPath(id: string): string {
  return `/api/v1/group-projects/${encodeURIComponent(id)}/own-grants`;
}
