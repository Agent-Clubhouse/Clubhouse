/**
 * Shared route paths, limits, request/response shapes and validators for
 * managed-library and template write remote parity (#4662).
 */
import type {
  ManagedAgentSetup,
  ManagedPartContent,
  ManagedPersonaCopiesRemoval,
  ManagedPlainChoice,
  ManagedTemplate,
  ManagedTemplateChange,
  ManagedTemplatePushTarget,
  ManagedTemplateSettings,
  ProjectPartChoice,
  ProjectPartReview,
  ProjectTemplateReview,
} from './managed-agents-types';
import {
  isManagedPartKind,
  isValidManagedPartId,
  type RemoteManagedPartSummary,
  type RemoteManagedSetupInput,
} from './remote-managed-reads';
import type { DurableAgentConfig } from './types';

export const MANAGED_WRITES_LIMITS = {
  /** Covers a 1 MiB block at worst-case 6x JSON escaping plus metadata, within the 8 MiB control frame cap. */
  maxPartWriteBodyBytes: 7 * 1024 * 1024,
  /** Covers small JSON write payloads including 6x escaping of names, descriptions and metadata. */
  maxWriteBodyBytes: 256 * 1024,
  maxEmptyBodyBytes: 4 * 1024,
  maxResponseBytes: 2 * 1024 * 1024,
} as const;

export const MANAGED_PARTS_CREATE_PATH = '/api/v1/app/managed-library/parts';

export function managedPartUpdatePath(partId: string): string {
  return `/api/v1/app/managed-library/parts/${encodeURIComponent(partId)}`;
}

export function managedPartForkPath(partId: string): string {
  return `/api/v1/app/managed-library/parts/${encodeURIComponent(partId)}/fork`;
}

export function managedPartDeletePath(partId: string): string {
  return `/api/v1/app/managed-library/parts/${encodeURIComponent(partId)}/delete`;
}

export function managedPartRestoreRevisionPath(partId: string): string {
  return `/api/v1/app/managed-library/parts/${encodeURIComponent(partId)}/restore-revision`;
}

export function managedTemplateDeletePath(templateId: string): string {
  return `/api/v1/app/managed-library/templates/${encodeURIComponent(templateId)}`;
}

export function managedTemplateFromAgentPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/managed/template-from-agent`;
}

export function managedCreateAgentPath(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/managed/agents`;
}

export function managedConvertAgentPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/managed/convert`;
}

export function managedUnmanageAgentPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/managed/unmanage`;
}

export function managedApplySettingsPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/managed/settings`;
}

export function managedClubhouseFeaturesPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/managed/clubhouse-features`;
}

export function managedRemovePersonaCopiesPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/managed/persona-copies/remove`;
}

export function managedReviewProjectPartPath(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/managed/parts/review`;
}

export function managedAddProjectPartPath(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/managed/parts/add`;
}

export function managedUpdateProjectPartPath(projectId: string, partId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/managed/parts/${encodeURIComponent(partId)}/update`;
}

export function managedKeepProjectPartPath(projectId: string, partId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/managed/parts/${encodeURIComponent(partId)}/keep`;
}

export function managedReviewProjectTemplatePath(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/managed/templates/review`;
}

export function managedAddProjectTemplatePath(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/managed/templates/add`;
}

export function managedUpdateProjectTemplatePath(projectId: string, templateId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/managed/templates/${encodeURIComponent(templateId)}/update`;
}

export function managedKeepProjectTemplatePath(projectId: string, templateId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/managed/templates/${encodeURIComponent(templateId)}/keep`;
}

export interface RemoteCreateManagedPartInput {
  name: string;
  description?: string;
  content: ManagedPartContent;
}

export interface RemoteUpdateManagedPartInput {
  expectedRevision: number;
  expectedName?: string;
  expectedDescription?: string;
  name?: string;
  description?: string;
  content?: ManagedPartContent;
}

export interface RemoteForkManagedPartInput {
  agent?: { projectId: string; agentId: string };
  name?: string;
}

export interface RemoteDeleteManagedPartInput {
  expectedRevision: number;
  mode: 'copy' | 'remove';
}

export interface RemoteRestorePartRevisionInput {
  revision: number;
  expectedRevision: number;
}

export interface RemoteTemplateFromAgentInput {
  name: string;
  description?: string;
}

export interface RemoteManagedPartSummaryResponse {
  part: RemoteManagedPartSummary;
}

export interface RemoteManagedDeletedResponse {
  deleted: true;
}

export interface RemoteManagedTemplateResponse {
  template: ManagedTemplate;
}

export interface RemoteCreateManagedAgentInput {
  name: string;
  color: string;
  templateId?: string;
  setup?: RemoteManagedSetupInput;
  settings?: ManagedTemplateSettings;
  creationRequestId?: string;
}

export interface RemoteConvertManagedAgentInput {
  keep: boolean;
  templateId?: string;
}

export type RemoteUnmanageAgentInput = ManagedPlainChoice;

export type RemoteApplyManagedSettingsPayload = Omit<ManagedTemplateSettings, 'model'> & {
  model?: string | null;
};

export interface RemoteApplyManagedSettingsInput {
  settings: RemoteApplyManagedSettingsPayload;
}

export interface RemoteSetClubhouseFeaturesInput {
  on: boolean;
}

export interface RemoteRemovePersonaCopiesInput {
  id: string;
  expectedRevision: number;
  expectedRemoved: number;
}

export type RemoteCreatedManagedAgent = Omit<DurableAgentConfig, 'worktreePath'>;

export interface RemoteManagedCreatedAgentResponse {
  agent: RemoteCreatedManagedAgent;
}

export interface RemoteManagedSetupResponse {
  setup: ManagedAgentSetup;
}

export interface RemoteManagedUnmanagedResponse {
  unmanaged: true;
}

export interface RemoteManagedSettingsAppliedResponse {
  applied: true;
}

export interface RemoteManagedClubhouseFeaturesResponse {
  on: boolean;
}

export interface RemoteManagedPersonaCopiesRemovalResponse {
  removal: ManagedPersonaCopiesRemoval;
}

export interface RemoteReviewProjectPartInput {
  key: string;
}

export interface RemoteAddProjectPartInput {
  key: string;
  hash: string;
  choice: ProjectPartChoice;
}

export interface RemoteUpdateProjectPartInput {
  expectedRevision: number;
  hash: string;
}

export interface RemoteKeepProjectPartInput {
  hash: string;
}

export interface RemoteReviewProjectTemplateInput {
  key: string;
  approvePermissions: boolean;
}

export interface RemoteAddProjectTemplateInput {
  key: string;
  hash: string;
  choice: { name: string; approvePermissions: boolean };
}

export interface RemoteUpdateProjectTemplateInput {
  hash: string;
  choice: {
    approvePermissions: boolean;
    targets: Array<{ projectId: string; agentId: string }>;
  };
}

export interface RemoteKeepProjectTemplateInput {
  hash: string;
}

export interface RemoteManagedTemplatePushTarget extends Omit<ManagedTemplatePushTarget, 'projectPath'> {
  projectId: string;
}

export interface RemoteProjectTemplateReview extends Omit<ProjectTemplateReview, 'push'> {
  push?: { changes: ManagedTemplateChange[]; targets: RemoteManagedTemplatePushTarget[] };
}

export interface RemoteProjectPartReviewResponse {
  review: ProjectPartReview;
}

export interface RemoteProjectTemplateReviewResponse {
  review: RemoteProjectTemplateReview;
}

export interface RemoteManagedKeptResponse {
  kept: true;
}

export interface RemoteUpdateProjectTemplateResponse {
  failed: Array<{ agentId: string; message: string }>;
}

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return !Object.keys(value).some((k) => PROTOTYPE_KEYS.has(k));
}

function isRemoteManagedPartConsumerShape(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  return typeof value.projectId === 'string'
    && typeof value.projectName === 'string'
    && typeof value.agentId === 'string'
    && typeof value.agentName === 'string'
    && typeof value.color === 'string'
    && typeof value.running === 'boolean'
    && !('projectPath' in value);
}

export function isRemoteManagedPartSummaryShape(value: unknown): value is RemoteManagedPartSummary {
  if (!isPlainRecord(value)) return false;
  if (!isValidManagedPartId(value.id)) return false;
  if (!isManagedPartKind(value.kind)) return false;
  if (typeof value.name !== 'string' || typeof value.description !== 'string') return false;
  if (typeof value.builtin !== 'boolean') return false;
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1) return false;
  if (typeof value.updatedAt !== 'string' || typeof value.preview !== 'string') return false;
  if (!Array.isArray(value.usedBy) || !value.usedBy.every(isRemoteManagedPartConsumerShape)) return false;
  if (!Array.isArray(value.templates) || !value.templates.every((t) => isPlainRecord(t) && typeof t.id === 'string' && typeof t.name === 'string')) return false;
  return true;
}

export function isRemoteManagedPartSummaryResponse(value: unknown): value is RemoteManagedPartSummaryResponse {
  return isPlainRecord(value) && Object.keys(value).length === 1 && isRemoteManagedPartSummaryShape(value.part);
}

export function isRemoteManagedDeletedResponse(value: unknown): value is RemoteManagedDeletedResponse {
  return isPlainRecord(value) && Object.keys(value).length === 1 && value.deleted === true;
}

export function isRemoteManagedTemplateShape(value: unknown): value is ManagedTemplate {
  if (!isPlainRecord(value)) return false;
  if (typeof value.id !== 'string' || !value.id) return false;
  if (typeof value.name !== 'string' || typeof value.description !== 'string') return false;
  if (typeof value.builtin !== 'boolean') return false;
  if (!isPlainRecord(value.setup)) return false;
  for (const key of ['blocks', 'skills', 'mcps'] as const) {
    const list = value.setup[key];
    if (!Array.isArray(list) || list.some((x) => typeof x !== 'string')) return false;
  }
  if (!isPlainRecord(value.settings)) return false;
  if ('projectPath' in value) return false;
  return true;
}

export function isRemoteManagedTemplateResponse(value: unknown): value is RemoteManagedTemplateResponse {
  return isPlainRecord(value) && Object.keys(value).length === 1 && isRemoteManagedTemplateShape(value.template);
}

export function isRemoteManagedSetupShape(value: unknown): value is ManagedAgentSetup {
  if (!isPlainRecord(value)) return false;
  if (value.version !== 1) return false;
  for (const key of ['blocks', 'skills', 'mcps'] as const) {
    const list = value[key];
    if (!Array.isArray(list) || list.some((x) => typeof x !== 'string')) return false;
  }
  if (value.templateId !== undefined && typeof value.templateId !== 'string') return false;
  return true;
}

export function isRemoteManagedCreatedAgentResponse(value: unknown): value is RemoteManagedCreatedAgentResponse {
  if (!isPlainRecord(value) || Object.keys(value).length !== 1 || !isPlainRecord(value.agent)) return false;
  const a = value.agent;
  if ('worktreePath' in a) return false;
  if (typeof a.id !== 'string' || !a.id || typeof a.name !== 'string' || typeof a.color !== 'string' || typeof a.createdAt !== 'string') return false;
  if (a.managed !== undefined && !isRemoteManagedSetupShape(a.managed)) return false;
  return true;
}

export function isRemoteManagedSetupResponse(value: unknown): value is RemoteManagedSetupResponse {
  return isPlainRecord(value) && Object.keys(value).length === 1 && isRemoteManagedSetupShape(value.setup);
}

export function isRemoteManagedUnmanagedResponse(value: unknown): value is RemoteManagedUnmanagedResponse {
  return isPlainRecord(value) && Object.keys(value).length === 1 && value.unmanaged === true;
}

export function isRemoteManagedSettingsAppliedResponse(value: unknown): value is RemoteManagedSettingsAppliedResponse {
  return isPlainRecord(value) && Object.keys(value).length === 1 && value.applied === true;
}

export function isRemoteManagedClubhouseFeaturesResponse(value: unknown): value is RemoteManagedClubhouseFeaturesResponse {
  return isPlainRecord(value) && Object.keys(value).length === 1 && typeof value.on === 'boolean';
}

export function isRemoteManagedPersonaCopiesRemovalResponse(value: unknown): value is RemoteManagedPersonaCopiesRemovalResponse {
  if (!isPlainRecord(value) || Object.keys(value).length !== 1 || !isPlainRecord(value.removal)) return false;
  const r = value.removal;
  return isValidManagedPartId(r.blockId)
    && Number.isSafeInteger(r.fromRevision) && (r.fromRevision as number) >= 1
    && Number.isSafeInteger(r.revision) && (r.revision as number) >= 1
    && Number.isSafeInteger(r.removed) && (r.removed as number) >= 1
    && Number.isSafeInteger(r.bytesSaved) && (r.bytesSaved as number) >= 0;
}

export function isRemoteProjectPartReviewResponse(value: unknown): value is RemoteProjectPartReviewResponse {
  if (!isPlainRecord(value) || Object.keys(value).length !== 1 || !isPlainRecord(value.review)) return false;
  const r = value.review;
  return isPlainRecord(r.item)
    && typeof r.item.key === 'string'
    && isManagedPartKind(r.item.kind)
    && typeof r.projectName === 'string'
    && isPlainRecord(r.content)
    && Array.isArray(r.droppedEnvValues)
    && Array.isArray(r.dependencies)
    && Array.isArray(r.matches)
    && typeof r.suggestedName === 'string';
}

export function isRemoteProjectTemplateReviewResponse(value: unknown): value is RemoteProjectTemplateReviewResponse {
  if (!isPlainRecord(value) || Object.keys(value).length !== 1 || !isPlainRecord(value.review)) return false;
  const r = value.review;
  if (!isPlainRecord(r.item) || typeof r.item.key !== 'string' || typeof r.projectName !== 'string') return false;
  if (typeof r.description !== 'string' || !Array.isArray(r.refs) || !Array.isArray(r.settings) || !Array.isArray(r.permissions) || !Array.isArray(r.notes) || typeof r.suggestedName !== 'string') return false;
  if (r.push !== undefined) {
    if (!isPlainRecord(r.push) || !Array.isArray(r.push.changes) || !Array.isArray(r.push.targets)) return false;
    for (const t of r.push.targets) {
      if (!isPlainRecord(t) || 'projectPath' in t || typeof t.projectId !== 'string' || typeof t.agentId !== 'string' || typeof t.agentName !== 'string' || typeof t.running !== 'boolean') return false;
    }
  }
  return true;
}

export function isRemoteManagedKeptResponse(value: unknown): value is RemoteManagedKeptResponse {
  return isPlainRecord(value) && Object.keys(value).length === 1 && value.kept === true;
}

export function isRemoteUpdateProjectTemplateResponse(value: unknown): value is RemoteUpdateProjectTemplateResponse {
  if (!isPlainRecord(value) || Object.keys(value).length !== 1 || !Array.isArray(value.failed)) return false;
  return value.failed.every((f) => isPlainRecord(f) && typeof f.agentId === 'string' && typeof f.message === 'string');
}
