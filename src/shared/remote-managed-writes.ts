/**
 * Shared route paths, limits, request/response shapes and validators for
 * managed-library and template write remote parity (#4662).
 */
import type { ManagedPartContent, ManagedTemplate } from './managed-agents-types';
import { isManagedPartKind, isValidManagedPartId, type RemoteManagedPartSummary } from './remote-managed-reads';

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
