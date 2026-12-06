/**
 * Shared route builders, validation helpers, and bounds for remote connection
 * inventory & canvas navigation parity routes (#4664).
 */
import { hasAsciiControl } from './ascii-control';
import type { NavigableCanvasTargetKind } from './canvas-persistence';

export const CONNECTIONS_PARITY_LIMITS = {
  maxIdLength: 200,
  maxAddressLength: 400,
  maxBodyBytes: 64 * 1024,
  maxGuidanceBodyBytes: 512 * 1024,
  maxInstructionEntries: 256,
  maxInstructionKeyLength: 200,
  maxInstructionValueLength: 64_000,
  maxRevisionLength: 256,
  maxResponseBytes: 2 * 1024 * 1024,
} as const;

const NAVIGABLE_KINDS: ReadonlySet<string> = new Set<NavigableCanvasTargetKind>([
  'group-project',
  'browser',
  'terminal',
]);

export function isValidConnectionId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= CONNECTIONS_PARITY_LIMITS.maxIdLength
    && !hasAsciiControl(value);
}

export function isValidConnectionAddress(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= CONNECTIONS_PARITY_LIMITS.maxAddressLength
    && !hasAsciiControl(value);
}

export function isValidSafeProjectId(value: unknown): value is string {
  return isValidConnectionId(value)
    && !value.includes('/')
    && !value.includes('\\')
    && !value.includes('..');
}

export function isNavigableCanvasTargetKind(value: unknown): value is NavigableCanvasTargetKind {
  return typeof value === 'string' && NAVIGABLE_KINDS.has(value);
}

export const remoteBindingsPath = (): string => '/api/v1/connections/bindings';
export const remoteToolConnectionsPath = (): string => '/api/v1/connections/tool-connections';
export const remoteDispatcherLinksPath = (): string => '/api/v1/connections/dispatcher-links';

export function remoteConnectionSourcesPath(agentId: string): string {
  return `/api/v1/connections/sources?${new URLSearchParams({ agentId }).toString()}`;
}

export function remoteCardTargetsPath(agentId: string): string {
  return `/api/v1/connections/card-targets?${new URLSearchParams({ agentId }).toString()}`;
}

export function remoteCanvasTargetsPath(kind: NavigableCanvasTargetKind, targetId: string): string {
  return `/api/v1/connections/canvas-targets?${new URLSearchParams({ kind, targetId }).toString()}`;
}

export function remoteCanvasNavigationPath(
  kind: NavigableCanvasTargetKind,
  targetId: string,
  projectId?: string,
): string {
  const qs = new URLSearchParams({ kind, targetId });
  if (projectId !== undefined) qs.set('projectId', projectId);
  return `/api/v1/connections/canvas-navigation?${qs.toString()}`;
}

export function remoteAgentTargetPath(agentId: string): string {
  return `/api/v1/connections/agent-target?${new URLSearchParams({ agentId }).toString()}`;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

export function isValidInstructionsMap(value: unknown): value is Record<string, string> {
  if (!isPlainObject(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > CONNECTIONS_PARITY_LIMITS.maxInstructionEntries) return false;
  return entries.every(([k, v]) => (
    k.length > 0
    && k.length <= CONNECTIONS_PARITY_LIMITS.maxInstructionKeyLength
    && typeof v === 'string'
    && v.length <= CONNECTIONS_PARITY_LIMITS.maxInstructionValueLength
  ));
}

export function isValidSaveGuidanceRequest(
  value: unknown,
): value is { instructions: Record<string, string>; revision: string; replaceAcrossSources?: boolean } {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ['instructions', 'revision', 'replaceAcrossSources'])) return false;
  if (!isValidInstructionsMap(value.instructions)) return false;
  if (typeof value.revision !== 'string' || !value.revision || value.revision.length > CONNECTIONS_PARITY_LIMITS.maxRevisionLength) {
    return false;
  }
  if (value.replaceAcrossSources !== undefined && typeof value.replaceAcrossSources !== 'boolean') return false;
  return true;
}

export function remoteConnectionGuidancePath(agentId: string, targetId: string): string {
  return `/api/v1/connections/guidance?${new URLSearchParams({ agentId, targetId }).toString()}`;
}

export function remoteConnectionToolCatalogPath(agentId: string, targetId: string): string {
  return `/api/v1/connections/guidance/tool-catalog?${new URLSearchParams({ agentId, targetId }).toString()}`;
}

export const remotePreviewConnectionGuidancePath = (): string => '/api/v1/connections/guidance/preview';
export const remoteSaveConnectionGuidancePath = (): string => '/api/v1/connections/guidance';
export const remoteSetInstructionsPath = (): string => '/api/v1/connections/instructions';
