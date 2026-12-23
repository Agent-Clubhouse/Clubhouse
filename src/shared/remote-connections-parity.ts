/**
 * Shared validation helpers and bounds for remote connection
 * inventory & canvas navigation parity routes (#4664).
 */
import { isMachineFingerprint } from './agent-address';
import { hasAsciiControl } from './ascii-control';
import type { NavigableCanvasTargetKind } from './canvas-persistence';
import type { ConnectionSourceKind } from './connection-sources';
import { MCP_BIND_RESTORE, MCP_UNBIND_CANVAS_CLEANUP, type McpBindCause, type McpUnbindCause } from './mcp-unbind';
import { isRecord } from './records';
import { closedRecord, isBoolean, isString, listOf, oneOf, optional, text, type Checked } from './shapes';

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

const line = (max: number, min = 1) => (value: unknown): value is string =>
  isString(value) && value.length >= min && value.length <= max && !hasAsciiControl(value);

export const isValidConnectionId = line(CONNECTIONS_PARITY_LIMITS.maxIdLength);
export const isValidConnectionAddress = line(CONNECTIONS_PARITY_LIMITS.maxAddressLength);

export function isValidSafeProjectId(value: unknown): value is string {
  return isValidConnectionId(value)
    && !value.includes('/')
    && !value.includes('\\')
    && !value.includes('..');
}

export const isNavigableCanvasTargetKind = oneOf<NavigableCanvasTargetKind>('group-project', 'browser', 'terminal');

export function isValidInstructionsMap(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) return false;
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

export const isValidSaveGuidanceRequest = closedRecord({
  instructions: isValidInstructionsMap,
  revision: text(CONNECTIONS_PARITY_LIMITS.maxRevisionLength, 1),
  replaceAcrossSources: optional(isBoolean),
});

export const isValidToolNameList = (value: unknown, maxItems = 100): value is string[] => listOf(line(100), maxItems)(value);

export const isValidConnectionSourceKind = oneOf<ConnectionSourceKind>(
  'canvas', 'helper', 'dispatcher_auto', 'tool_link', 'dispatcher_link',
  'user_link', 'group_member', 'card_link', 'dispatcher_federation', 'other',
);

/** A connection made from the Connections card. Machine ids are Annex fingerprints. */
export const isValidAddCardConnection = closedRecord({
  agentId: isValidConnectionId,
  targetId: isValidConnectionId,
  targetKind: oneOf('agent', 'dispatcher', 'group-project'),
  machineId: optional((value: unknown): value is string => isString(value) && isMachineFingerprint(value)),
  twoWay: isBoolean,
  allow: listOf(line(100), 50),
  allowBack: listOf(line(100), 50),
});
export type AddCardConnection = Checked<typeof isValidAddCardConnection>;

/*
 * The 409 codes of `POST /api/v1/connections/disabled-tools` are about the change,
 * never the caller's authorization (401/403).
 * Refused: it wasn't saved; tools it turned off may be kept off on that computer.
 * Enable unavailable: refused before anything, so nothing changed.
 * Unconfirmed: no answer to go by; it may or may not have been applied.
 */
export const SET_TOOLS_REFUSED = 'set_disabled_tools_refused';
export const SET_TOOLS_ENABLE_UNAVAILABLE = 'set_disabled_tools_enable_unavailable';
export const SET_TOOLS_UNCONFIRMED = 'set_disabled_tools_unconfirmed';
export const SET_TOOLS_ENABLE_UNAVAILABLE_MESSAGE = 'This would turn on tools that are off for this member, which can’t be done this way. Nothing was changed. Update Clubhouse on this device and on the group project’s computer.';
export const SET_TOOLS_KEPT_OFF_MESSAGE = 'Tools you turned off stay off for this member on that computer.';
export const SET_TOOLS_UNKNOWN_MESSAGE = 'It isn’t known whether the switches changed. Check them on the other computer before making a new change.';

export const isValidRemoteSourceKind = oneOf('user_link', 'card_link', 'tool_link');
export type RemoteSourceRemovalKind = Checked<typeof isValidRemoteSourceKind>;

export function isValidBindCause(value: unknown): value is McpBindCause {
  return value === MCP_BIND_RESTORE;
}

export function isValidUnbindCause(value: unknown): value is McpUnbindCause {
  return value === MCP_UNBIND_CANVAS_CLEANUP;
}

export const isValidBindTarget = closedRecord({
  targetId: isValidConnectionAddress,
  targetKind: oneOf('browser', 'agent', 'terminal', 'group-project'),
  label: line(200),
  agentName: optional(line(200, 0)),
  targetName: optional(line(200, 0)),
  projectName: optional(line(200, 0)),
});
export type RemoteBindTarget = Checked<typeof isValidBindTarget>;
