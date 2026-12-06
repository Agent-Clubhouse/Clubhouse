/**
 * Shared route paths, validators and response shapes for read-only
 * managed-library remote parity (#4662).
 */
import type {
  ManagedConvertPreview,
  ManagedPartContent,
  ManagedPartKind,
  ManagedPartSummary,
  ManagedPersonaCopies,
  ManagedPlainPreview,
  ManagedPreview,
  ManagedTemplateSettings,
  ProjectPartsInventory,
  ProjectTemplatesInventory,
} from './managed-agents-types';

export const MANAGED_PART_KINDS: readonly ManagedPartKind[] = ['block', 'skill', 'mcp'];
export const MANAGED_READS_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MANAGED_PARTS_MAX_LIMIT = 200;
export const MANAGED_SETUP_MAX_PARTS = 100;
const PART_ID_RE = /^[A-Za-z0-9][\w.:-]{0,127}$/;
const CLI_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isManagedPartKind(value: unknown): value is ManagedPartKind {
  return typeof value === 'string' && (MANAGED_PART_KINDS as readonly string[]).includes(value);
}

export function isValidManagedPartId(value: unknown): value is string {
  return typeof value === 'string' && PART_ID_RE.test(value) && !value.includes('..') && !PROTOTYPE_KEYS.has(value);
}

export function isValidManagedCliId(value: unknown): value is string {
  return typeof value === 'string' && CLI_ID_RE.test(value) && !value.includes('..') && !PROTOTYPE_KEYS.has(value);
}

export interface RemoteManagedSetupInput {
  blocks: string[];
  skills: string[];
  mcps: string[];
  templateId?: string;
}

export interface RemoteManagedDraftPreviewInput {
  name: string;
  setup: RemoteManagedSetupInput;
  settings?: ManagedTemplateSettings;
}

export interface RemoteManagedPartConsumer {
  projectId: string;
  projectName: string;
  agentId: string;
  agentName: string;
  color: string;
  running: boolean;
}

export interface RemoteManagedPartSummary extends Omit<ManagedPartSummary, 'usedBy'> {
  usedBy: RemoteManagedPartConsumer[];
}

export interface RemoteManagedPart extends RemoteManagedPartSummary {
  content: ManagedPartContent;
}

export type RemoteProjectTemplatesInventory = Omit<ProjectTemplatesInventory, 'projectPath'>;

export interface RemoteManagedPartsListResponse {
  kind: ManagedPartKind;
  parts: RemoteManagedPartSummary[];
  total: number;
  offset: number;
  next: number | null;
}
export interface RemoteManagedPartResponse { part: RemoteManagedPart }
export interface RemoteManagedConsumersResponse { partId: string; consumers: RemoteManagedPartConsumer[] }
export interface RemoteManagedModelEffortsResponse { cli: string; efforts: Record<string, string[]> }
export interface RemoteManagedProjectGitExcludesResponse { projectId: string; excludes: string[] }
export interface RemoteManagedProjectPartsResponse { inventory: ProjectPartsInventory }
export interface RemoteManagedProjectTemplatesResponse { projects: RemoteProjectTemplatesInventory[] }
export interface RemoteManagedPreviewResponse { preview: ManagedPreview }
export interface RemoteManagedPlainPreviewResponse { preview: ManagedPlainPreview }
export interface RemoteManagedConvertPreviewResponse { preview: ManagedConvertPreview }
export interface RemoteManagedPersonaCopiesResponse { copies: ManagedPersonaCopies[] }

export const MANAGED_PROJECT_TEMPLATES_PATH = '/api/v1/app/managed-library/project-templates';

export function managedPartsListPath(kind: ManagedPartKind, options?: { offset?: number; limit?: number }): string {
  const qs = new URLSearchParams({ kind });
  if (options?.offset !== undefined) qs.set('offset', String(options.offset));
  if (options?.limit !== undefined) qs.set('limit', String(options.limit));
  return `/api/v1/app/managed-library/parts?${qs.toString()}`;
}
export function managedPartPath(partId: string): string {
  return `/api/v1/app/managed-library/parts/${encodeURIComponent(partId)}`;
}
export function managedPartConsumersPath(partId: string): string {
  return `/api/v1/app/managed-library/parts/${encodeURIComponent(partId)}/consumers`;
}
export function managedModelEffortsPath(cli: string): string {
  return `/api/v1/app/managed-library/model-efforts?cli=${encodeURIComponent(cli)}`;
}
export function managedProjectGitExcludesPath(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/managed/git-excludes`;
}
export function managedProjectPartsPath(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/managed/parts`;
}
export function managedPreviewDraftPath(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/managed/preview-draft`;
}
export function managedPreviewPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/managed/preview`;
}
export function managedPreviewUnmanagePath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/managed/preview-unmanage`;
}
export function managedPreviewConvertPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/managed/preview-convert`;
}
export function managedPersonaCopiesPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/managed/persona-copies`;
}
