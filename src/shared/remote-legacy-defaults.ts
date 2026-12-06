/**
 * Shared route paths, types and strict validators for remote legacy-defaults
 * parity over Annex (#4667):
 * - GET  /api/v1/projects/:id/legacy-defaults
 * - GET  /api/v1/projects/:id/legacy-defaults/import-preview
 * - POST /api/v1/projects/:id/legacy-defaults/import
 * - GET  /api/v1/projects/:id/agents/:agentId/legacy-defaults/copy-preview
 * - POST /api/v1/projects/:id/agents/:agentId/legacy-defaults/copy
 * - GET  /api/v1/projects/:id/legacy-defaults/new-agent-copy-preview
 */
import type {
  LegacyChange,
  LegacyCopyPreview,
  LegacyDefaultsSummary,
  LegacyImportPreview,
  LegacyImportResult,
} from './legacy-defaults-types';
import { isSafeRemoteConfigId } from './remote-durable-config';

export { isSafeRemoteConfigId };

export const LEGACY_DEFAULTS_PARITY_LIMITS = {
  maxBodyBytes: 4 * 1024,
  maxResponseBytes: 512 * 1024,
} as const;

const NEW_AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ORCHESTRATOR_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const VALID_CHANGE_ITEMS = new Set<LegacyChange['item']>([
  'instructions',
  'permissions',
  'mcp',
  'buildCommand',
  'testCommand',
  'lintCommand',
]);
const VALID_CHANGE_ACTIONS = new Set<LegacyChange['action']>([
  'write',
  'append',
  'merge',
  'set',
  'unchanged',
  'skip',
]);

export function isValidLegacyDefaultsNewAgentName(value: unknown): value is string {
  return typeof value === 'string'
    && NEW_AGENT_NAME_PATTERN.test(value)
    && !value.includes('..')
    && !value.endsWith('.')
    && !value.endsWith('.lock');
}

export function isValidLegacyDefaultsOrchestratorId(value: unknown): value is string {
  return typeof value === 'string' && ORCHESTRATOR_ID_PATTERN.test(value);
}

export function remoteLegacyDefaultsDescribePath(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/legacy-defaults`;
}

export function remoteLegacyDefaultsPreviewImportPath(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/legacy-defaults/import-preview`;
}

export function remoteLegacyDefaultsImportPath(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/legacy-defaults/import`;
}

export function remoteLegacyDefaultsPreviewCopyPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/legacy-defaults/copy-preview`;
}

export function remoteLegacyDefaultsCopyPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/legacy-defaults/copy`;
}

export function remoteLegacyDefaultsPreviewCopyNewPath(
  projectId: string,
  name: string,
  orchestrator?: string,
): string {
  const qs = new URLSearchParams({ name });
  if (orchestrator !== undefined) qs.set('orchestrator', orchestrator);
  return `/api/v1/projects/${encodeURIComponent(projectId)}/legacy-defaults/new-agent-copy-preview?${qs.toString()}`;
}

export interface RemoteLegacyDefaultsDescribeResponse {
  projectId: string;
  summary: LegacyDefaultsSummary;
}

export interface RemoteLegacyDefaultsImportPreviewResponse {
  projectId: string;
  preview: LegacyImportPreview;
}

export interface RemoteLegacyDefaultsImportResponse {
  projectId: string;
  result: LegacyImportResult;
}

export interface RemoteLegacyDefaultsCopyPreviewResponse {
  projectId: string;
  agentId: string;
  preview: LegacyCopyPreview;
}

export interface RemoteLegacyDefaultsCopyResponse {
  projectId: string;
  agentId: string;
  result: LegacyCopyPreview;
}

export interface RemoteLegacyDefaultsNewAgentCopyPreviewResponse {
  projectId: string;
  preview: LegacyCopyPreview;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((x) => typeof x === 'string');
}

function isLegacyChange(value: unknown): value is LegacyChange {
  if (!isPlainObject(value)) return false;
  return VALID_CHANGE_ITEMS.has(value.item as LegacyChange['item'])
    && typeof value.target === 'string'
    && VALID_CHANGE_ACTIONS.has(value.action as LegacyChange['action'])
    && typeof value.detail === 'string';
}

export function isLegacyCopyPreview(value: unknown): value is LegacyCopyPreview {
  if (!isPlainObject(value)) return false;
  return typeof value.agentName === 'string'
    && typeof value.cli === 'string'
    && Array.isArray(value.changes)
    && value.changes.every(isLegacyChange)
    && (value.blocked === null || typeof value.blocked === 'string');
}

export function isLegacyDefaultsSummary(value: unknown): value is LegacyDefaultsSummary {
  if (!isPlainObject(value)) return false;
  if (
    typeof value.hasValues !== 'boolean'
    || typeof value.instructions !== 'string'
    || !Array.isArray(value.pluginInstructions)
    || !isPlainObject(value.permissions)
    || !isStringArray(value.permissions.allow)
    || !isStringArray(value.permissions.deny)
    || !Array.isArray(value.mcpServers)
    || typeof value.mcpJsonValid !== 'boolean'
    || typeof value.mcpJson !== 'string'
    || !isPlainObject(value.commands)
    || !Array.isArray(value.inheritingMcp)
    || !isStringArray(value.pluginsWithParts)
    || !Array.isArray(value.plainAgents)
  ) {
    return false;
  }
  if (!value.pluginInstructions.every((p) => isPlainObject(p) && typeof p.pluginId === 'string' && typeof p.label === 'string')) {
    return false;
  }
  if (!value.mcpServers.every((s) => isPlainObject(s) && typeof s.key === 'string' && (s.pluginId === undefined || typeof s.pluginId === 'string'))) {
    return false;
  }
  for (const key of ['buildCommand', 'testCommand', 'lintCommand']) {
    if (value.commands[key] !== undefined && typeof value.commands[key] !== 'string') return false;
  }
  if (!value.inheritingMcp.every((a) => isPlainObject(a) && typeof a.id === 'string' && typeof a.name === 'string')) {
    return false;
  }
  if (!value.plainAgents.every((a) => isPlainObject(a) && typeof a.id === 'string' && typeof a.name === 'string' && typeof a.cli === 'string')) {
    return false;
  }
  return true;
}

export function isLegacyImportPreview(value: unknown): value is LegacyImportPreview {
  if (!isPlainObject(value)) return false;
  if (!Array.isArray(value.parts) || !isStringArray(value.notes)) return false;
  return value.parts.every((p) => (
    isPlainObject(p)
    && (p.kind === 'block' || p.kind === 'mcp')
    && typeof p.name === 'string'
    && (p.status === 'new' || p.status === 'in_library')
    && (p.pluginId === undefined || typeof p.pluginId === 'string')
  ));
}

export function isLegacyImportResult(value: unknown): value is LegacyImportResult {
  if (!isPlainObject(value)) return false;
  const isPartRef = (p: unknown) => (
    isPlainObject(p)
    && typeof p.id === 'string'
    && (p.kind === 'block' || p.kind === 'mcp')
    && typeof p.name === 'string'
  );
  return Array.isArray(value.created)
    && value.created.every(isPartRef)
    && Array.isArray(value.existing)
    && value.existing.every(isPartRef)
    && (value.pluginParts === undefined || isStringArray(value.pluginParts))
    && isStringArray(value.notes);
}

export function isRemoteLegacyDefaultsDescribeResponse(
  value: unknown,
  projectId: string,
): value is RemoteLegacyDefaultsDescribeResponse {
  return isPlainObject(value) && value.projectId === projectId && isLegacyDefaultsSummary(value.summary);
}

export function isRemoteLegacyDefaultsImportPreviewResponse(
  value: unknown,
  projectId: string,
): value is RemoteLegacyDefaultsImportPreviewResponse {
  return isPlainObject(value) && value.projectId === projectId && isLegacyImportPreview(value.preview);
}

export function isRemoteLegacyDefaultsImportResponse(
  value: unknown,
  projectId: string,
): value is RemoteLegacyDefaultsImportResponse {
  return isPlainObject(value) && value.projectId === projectId && isLegacyImportResult(value.result);
}

export function isRemoteLegacyDefaultsCopyPreviewResponse(
  value: unknown,
  projectId: string,
  agentId: string,
): value is RemoteLegacyDefaultsCopyPreviewResponse {
  return isPlainObject(value)
    && value.projectId === projectId
    && value.agentId === agentId
    && isLegacyCopyPreview(value.preview);
}

export function isRemoteLegacyDefaultsCopyResponse(
  value: unknown,
  projectId: string,
  agentId: string,
): value is RemoteLegacyDefaultsCopyResponse {
  return isPlainObject(value)
    && value.projectId === projectId
    && value.agentId === agentId
    && isLegacyCopyPreview(value.result);
}

export function isRemoteLegacyDefaultsNewAgentCopyPreviewResponse(
  value: unknown,
  projectId: string,
): value is RemoteLegacyDefaultsNewAgentCopyPreviewResponse {
  return isPlainObject(value) && value.projectId === projectId && isLegacyCopyPreview(value.preview);
}
