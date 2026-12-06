/**
 * Shared route builders, validation helpers, and bounds for remote connection
 * inventory & canvas navigation parity routes (#4664).
 */
import { isMachineFingerprint } from './agent-address';
import { hasAsciiControl } from './ascii-control';
import type { NavigableCanvasTargetKind } from './canvas-persistence';
import type { AddCardConnection } from './connection-picker';
import type { ConnectionSourceKind } from './connection-sources';
import { MCP_BIND_RESTORE, MCP_UNBIND_CANVAS_CLEANUP, type McpBindCause, type McpUnbindCause } from './mcp-unbind';

export const CONNECTIONS_PARITY_LIMITS = {
  maxIdLength: 200,
  maxAddressLength: 400,
  maxBodyBytes: 64 * 1024,
  maxGuidanceBodyBytes: 20 * 1024 * 1024,
  maxGuidanceResponseBytes: 22 * 1024 * 1024,
  maxInstructionEntries: 256,
  maxInstructionKeyLength: 200,
  maxInstructionValueLength: 64_000,
  maxRevisionLength: 256,
  maxResponseBytes: 2 * 1024 * 1024,
} as const;

/** Minimized project metadata returned by remote agent navigation resolution (#4664). */
export interface RemoteAgentNavigationProject {
  id: string;
  name: string;
  displayName?: string;
}

/** Minimized durable agent metadata returned by remote agent navigation resolution (#4664). */
export interface RemoteAgentNavigationConfig {
  id: string;
  name: string;
  color: string;
  icon?: string;
  emoji?: string;
  orchestrator?: string;
  model?: string;
  parentAgentId?: string;
  creation?: {
    state: 'creating' | 'failed';
    reason?: string;
  };
}

export type RemoteAgentNavigationTarget =
  | { project: RemoteAgentNavigationProject; config?: RemoteAgentNavigationConfig }
  | { error: string };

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
    && !hasAsciiControl(k)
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

const CARD_TARGET_KINDS: ReadonlySet<string> = new Set(['agent', 'dispatcher', 'group-project']);
const CONNECTION_SOURCE_KINDS: ReadonlySet<string> = new Set<ConnectionSourceKind>([
  'canvas', 'helper', 'dispatcher_auto', 'tool_link', 'dispatcher_link',
  'user_link', 'group_member', 'card_link', 'dispatcher_federation', 'other',
]);

export function isValidToolNameList(value: unknown, maxItems = 100): value is string[] {
  return Array.isArray(value)
    && value.length <= maxItems
    && value.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 100 && !hasAsciiControl(item));
}

export function isValidConnectionSourceKind(value: unknown): value is ConnectionSourceKind {
  return typeof value === 'string' && CONNECTION_SOURCE_KINDS.has(value);
}

export function isValidAddCardConnection(value: unknown): value is AddCardConnection {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ['agentId', 'targetId', 'targetKind', 'machineId', 'twoWay', 'allow', 'allowBack'])) {
    return false;
  }
  if (!isValidConnectionId(value.agentId) || !isValidConnectionId(value.targetId)) return false;
  if (typeof value.targetKind !== 'string' || !CARD_TARGET_KINDS.has(value.targetKind)) return false;
  if (value.machineId !== undefined && (typeof value.machineId !== 'string' || !isMachineFingerprint(value.machineId))) return false;
  if (typeof value.twoWay !== 'boolean') return false;
  if (!isValidToolNameList(value.allow, 50) || !isValidToolNameList(value.allowBack, 50)) return false;
  return true;
}

export const remoteAddCardConnectionPath = (): string => '/api/v1/connections/card';
export const remoteMakeTwoWayPath = (): string => '/api/v1/connections/make-two-way';
export const remoteSetDisabledToolsPath = (): string => '/api/v1/connections/disabled-tools';
export const remoteSetLocalWakePath = (): string => '/api/v1/connections/local-wake';
export const remoteRemoveConnectionSourcePath = (): string => '/api/v1/connections/sources/remove';

export type RemoteSourceRemovalKind = 'user_link' | 'card_link' | 'tool_link';
const REMOTE_SOURCE_KINDS: ReadonlySet<string> = new Set<RemoteSourceRemovalKind>(['user_link', 'card_link', 'tool_link']);
const BINDABLE_TARGET_KINDS: ReadonlySet<string> = new Set(['browser', 'agent', 'terminal', 'group-project']);

export interface RemoteBindTarget {
  targetId: string;
  targetKind: 'browser' | 'agent' | 'terminal' | 'group-project';
  label: string;
  agentName?: string;
  targetName?: string;
  projectName?: string;
}

export function isValidRemoteSourceKind(value: unknown): value is RemoteSourceRemovalKind {
  return typeof value === 'string' && REMOTE_SOURCE_KINDS.has(value);
}

export function isValidBindCause(value: unknown): value is McpBindCause {
  return value === MCP_BIND_RESTORE;
}

export function isValidUnbindCause(value: unknown): value is McpUnbindCause {
  return value === MCP_UNBIND_CANVAS_CLEANUP;
}

function isOptionalLabel(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && value.length <= 200 && !hasAsciiControl(value));
}

export function isValidBindTarget(value: unknown): value is RemoteBindTarget {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ['targetId', 'targetKind', 'label', 'agentName', 'targetName', 'projectName'])) {
    return false;
  }
  if (!isValidConnectionAddress(value.targetId)) return false;
  if (typeof value.targetKind !== 'string' || !BINDABLE_TARGET_KINDS.has(value.targetKind)) return false;
  if (typeof value.label !== 'string' || value.label.length === 0 || value.label.length > 200 || hasAsciiControl(value.label)) {
    return false;
  }
  return isOptionalLabel(value.agentName) && isOptionalLabel(value.targetName) && isOptionalLabel(value.projectName);
}

export const remoteSetToolsAcrossMachinesPath = (): string => '/api/v1/connections/remote-tools';
export const remoteRemoveRemoteSourcePath = (): string => '/api/v1/connections/remote-sources/remove';
export const remoteBindWirePath = (): string => '/api/v1/connections/bind';
export const remoteUnbindWirePath = (): string => '/api/v1/connections/unbind';
