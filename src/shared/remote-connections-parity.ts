/**
 * Shared route builders, validation helpers, and bounds for remote connection
 * inventory & canvas navigation parity routes (#4664).
 */
import { hasAsciiControl } from './ascii-control';
import type { NavigableCanvasTargetKind } from './canvas-persistence';

export const CONNECTIONS_PARITY_LIMITS = {
  maxIdLength: 200,
  maxAddressLength: 400,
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
