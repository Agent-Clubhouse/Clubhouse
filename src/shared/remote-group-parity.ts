/**
 * Shared route paths, validators and response shapes for group-project
 * remote parity (#4677).
 */
import type {
  AutoJoinPreview,
  GroupProject,
  GroupProjectCoverage,
  GroupProjectCreateHost,
  GroupProjectCreateOptions,
  GroupProjectMembershipOptions,
  GroupProjectMembershipView,
  GroupProjectOperations,
  GroupProjectRolesView,
  GroupProjectScope,
  GroupProjectScopeOptions,
  RemoteCreateOutcome,
} from './group-project-types';
import type { GroupProjectRosterView } from './group-project-roster';
import { isMachineFingerprint } from './agent-address';
import { hasForbiddenAnnexDeviceNameChars } from './annex-device-name';
import { GROUP_PROJECT_NAME_MAX } from './group-project-network';

export const GROUP_PARITY_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const GROUP_PARITY_MAX_LIST_LIMIT = 200;
export const GROUP_PARITY_MAX_EXCLUDED = 500;
export const GROUP_PARITY_MAX_MEMBER_ADDRESS_LENGTH = 300;
export const GROUP_PARITY_MAX_MESSAGE_BYTES = 128 * 1024;
/** Body cap for inject-message covering worst-case 6x JSON escaping of GROUP_PARITY_MAX_MESSAGE_BYTES plus envelope headroom. */
export const GROUP_PARITY_INJECT_BODY_MAX_BYTES = 1024 * 1024;
/** Body cap for multi-address membership/create payloads (500 x 300-byte addresses x 6x JSON escaping + envelope). */
export const GROUP_PARITY_MEMBERSHIP_BODY_MAX_BYTES = 1024 * 1024;

export type GroupParityOwnGrant = 'deliver' | 'wake' | 'actions';
export type GroupParityOwnGrantMode = 'allow' | 'off';

export function isGroupParityOwnGrant(value: unknown): value is GroupParityOwnGrant {
  return value === 'deliver' || value === 'wake' || value === 'actions';
}

export function isGroupParityOwnGrantMode(value: unknown): value is GroupParityOwnGrantMode {
  return value === 'allow' || value === 'off';
}

const GROUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const MEMBER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function isValidGroupParityId(value: unknown): value is string {
  return typeof value === 'string' && GROUP_ID_RE.test(value) && !value.includes('..') && !PROTOTYPE_KEYS.has(value);
}

export function isValidGroupMemberAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > GROUP_PARITY_MAX_MEMBER_ADDRESS_LENGTH) return false;
  if (value !== value.trim() || value.includes('..') || PROTOTYPE_KEYS.has(value)) return false;
  const at = value.indexOf('@');
  if (at === -1) return MEMBER_ID_RE.test(value);
  if (value.indexOf('@', at + 1) !== -1) return false;
  const agentId = value.slice(0, at);
  const machine = value.slice(at + 1);
  return MEMBER_ID_RE.test(agentId) && !PROTOTYPE_KEYS.has(agentId) && isMachineFingerprint(machine);
}

export function isValidGroupConfirmLeavingInput(value: unknown): value is string[] {
  return Array.isArray(value)
    && value.length <= GROUP_PARITY_MAX_EXCLUDED
    && value.every((address) => isValidGroupMemberAddress(address));
}

export function isValidGroupAutomaticMembershipInput(value: unknown): value is { autoJoin: boolean; includeLinkedComputers: boolean } {
  if (!isRecord(value)) return false;
  if (Object.keys(value).some((k) => k !== 'autoJoin' && k !== 'includeLinkedComputers')) return false;
  return typeof value.autoJoin === 'boolean' && typeof value.includeLinkedComputers === 'boolean';
}

export function isValidGroupCreateHostTarget(value: unknown): value is string {
  return typeof value === 'string' && isMachineFingerprint(value);
}

export function isValidGroupCreateName(value: unknown): value is string {
  if (typeof value !== 'string' || hasForbiddenAnnexDeviceNameChars(value)) return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= GROUP_PROJECT_NAME_MAX;
}

export function isValidGroupCreateRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID_RE.test(value) && !PROTOTYPE_KEYS.has(value);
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
    if (value.excluded.some((a) => typeof a !== 'string' || !a.trim() || a.length > GROUP_PARITY_MAX_MEMBER_ADDRESS_LENGTH)) return false;
  }
  return true;
}

export function isValidGroupCreateOptionsInput(value: unknown): value is GroupProjectCreateOptions {
  if (!isRecord(value)) return false;
  if (Object.keys(value).some((k) => k !== 'projectId' && k !== 'scope' && k !== 'membership')) return false;
  if (value.projectId !== undefined && !isValidGroupParityId(value.projectId)) return false;
  if (value.scope !== undefined && !isValidGroupScopeInput(value.scope)) return false;
  if (value.membership !== undefined) {
    if (!isValidGroupMembershipOptionsInput(value.membership)) return false;
    if (value.membership.excluded !== undefined && value.membership.excluded.some((a) => !isValidGroupMemberAddress(a))) return false;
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
export interface RemoteGroupCreateHostsResponse { hosts: GroupProjectCreateHost[] }
export interface RemoteGroupCreateOnHostResponse { outcome: RemoteCreateOutcome }

const CREATE_HOST_STATES = new Set(['online', 'offline', 'needs_update', 'unavailable']);
const REMOTE_CREATE_REFUSAL_STATUSES = new Set(['refused', 'declined', 'expired', 'busy', 'unreachable', 'unsupported']);
const MEMBER_KINDS = new Set(['durable', 'helper', 'quick']);

function isResolvedMember(v: unknown): boolean {
  return isRecord(v)
    && typeof v.agentId === 'string'
    && typeof v.name === 'string'
    && MEMBER_KINDS.has(v.kind as string)
    && (v.via === 'auto' || v.via === 'explicit')
    && (v.projectId === undefined || typeof v.projectId === 'string')
    && (v.projectName === undefined || typeof v.projectName === 'string');
}

function isGroupProjectShape(v: unknown): boolean {
  return isRecord(v)
    && typeof v.id === 'string'
    && typeof v.name === 'string'
    && typeof v.description === 'string'
    && typeof v.instructions === 'string'
    && typeof v.createdAt === 'string'
    && isRecord(v.metadata);
}

export function isRemoteGroupMembersResponse(value: unknown): value is RemoteGroupMembersResponse {
  if (!isRecord(value) || !isRecord(value.membership)) return false;
  const m = value.membership;
  if (typeof m.groupProjectId !== 'string' || typeof m.managed !== 'boolean' || typeof m.autoJoin !== 'boolean') return false;
  if (m.deferred !== undefined && typeof m.deferred !== 'string') return false;
  if (m.includeLinkedComputers !== undefined && typeof m.includeLinkedComputers !== 'boolean') return false;
  if (m.automaticMembership !== undefined) {
    if (!isRecord(m.automaticMembership)
      || !isValidGroupScopeInput(m.automaticMembership.scope)
      || typeof m.automaticMembership.projectName !== 'string'
      || typeof m.automaticMembership.editable !== 'boolean') return false;
  }
  if (m.coverageLeaving !== undefined && (!Array.isArray(m.coverageLeaving) || !m.coverageLeaving.every(isResolvedMember))) return false;
  if (!Array.isArray(m.members) || !m.members.every(isResolvedMember)) return false;
  if (!Array.isArray(m.excluded) || !m.excluded.every((e) =>
    isRecord(e) && typeof e.agentId === 'string' && typeof e.name === 'string' && typeof e.excludedAt === 'string',
  )) return false;
  if (m.autoJoinOffer !== undefined) {
    if (!isRecord(m.autoJoinOffer)
      || !['pending', 'accepted', 'dismissed'].includes(m.autoJoinOffer.state as string)
      || !Array.isArray(m.autoJoinOffer.wouldJoin)
      || !m.autoJoinOffer.wouldJoin.every(isResolvedMember)) return false;
  }
  return true;
}

export function isRemoteGroupCreateHostsResponse(value: unknown): value is RemoteGroupCreateHostsResponse {
  if (!isRecord(value) || !Array.isArray(value.hosts)) return false;
  return value.hosts.every((h) =>
    isRecord(h)
    && (h.machine === null || typeof h.machine === 'string')
    && typeof h.name === 'string'
    && CREATE_HOST_STATES.has(h.state as string)
    && (h.reason === undefined || typeof h.reason === 'string'),
  );
}

export function isRemoteGroupCreateOnHostResponse(value: unknown): value is RemoteGroupCreateOnHostResponse {
  if (!isRecord(value) || !isRecord(value.outcome)) return false;
  const o = value.outcome;
  if (typeof o.requestId !== 'string' || typeof o.host !== 'string' || typeof o.hostName !== 'string') return false;
  if (o.status === 'created') {
    return typeof o.groupProjectId === 'string' && (o.project === null || isGroupProjectShape(o.project));
  }
  if (o.status === 'waiting') {
    return typeof o.expiresAt === 'string';
  }
  if (REMOTE_CREATE_REFUSAL_STATUSES.has(o.status as string)) {
    return typeof o.reason === 'string' && (o.maybeCreated === undefined || o.maybeCreated === true);
  }
  return false;
}

export const GROUP_PARITY_SCOPE_OPTIONS_PATH = '/api/v1/group-projects/scope-options';
export const GROUP_PARITY_PREVIEW_AUTO_JOIN_PATH = '/api/v1/group-projects/preview-auto-join';
export const GROUP_PARITY_INJECT_MESSAGE_PATH = '/api/v1/group-projects/inject-message';
export const GROUP_PARITY_CREATE_HOSTS_PATH = '/api/v1/group-projects/create-hosts';
export const GROUP_PARITY_CREATE_ON_HOST_PATH = '/api/v1/group-projects/create-on-host';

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
export function groupParityAddMemberPath(id: string): string {
  return `/api/v1/group-projects/${encodeURIComponent(id)}/members/add`;
}
export function groupParityExcludeMemberPath(id: string): string {
  return `/api/v1/group-projects/${encodeURIComponent(id)}/members/exclude`;
}
export function groupParityConfirmUnlinkedMembersPath(id: string): string {
  return `/api/v1/group-projects/${encodeURIComponent(id)}/members/confirm-unlinked`;
}
export function groupParityAutomaticMembershipPath(id: string): string {
  return `/api/v1/group-projects/${encodeURIComponent(id)}/automatic-membership`;
}
