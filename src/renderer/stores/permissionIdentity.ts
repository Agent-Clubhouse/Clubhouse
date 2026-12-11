import type { PendingPermissionInfo } from '../../shared/permission-types';
import { parseNamespacedId } from './remoteProjectStore';

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** Verify the requestId namespace matches the agentId's host route (local vs exact remote satellite). */
export function isValidPermissionRoute(agentId: string, requestId: string): boolean {
  const remoteAgent = parseNamespacedId(agentId);
  const remoteRequest = parseNamespacedId(requestId);
  return remoteAgent ? remoteRequest?.satelliteId === remoteAgent.satelliteId : !remoteRequest;
}

/**
 * Stable source/host/helper/request-scoped logical identity for a queued
 * permission request, independent of JS object identity and receiver-derived
 * timing fields (`createdAt`, `timeoutMs`) (#5261).
 */
export function permissionLogicalId(
  permission: Pick<PendingPermissionInfo, 'agentId' | 'requestId' | 'chatRequestId'>,
): string {
  const remoteAgent = parseNamespacedId(permission.agentId);
  const remoteReq = parseNamespacedId(permission.requestId);
  const host = remoteAgent?.satelliteId ?? remoteReq?.satelliteId ?? 'local';
  const helperId = remoteAgent?.agentId ?? permission.agentId;
  const reqId = remoteReq?.agentId ?? permission.requestId;
  const source = permission.chatRequestId ? `chat:${permission.chatRequestId}` : 'queue';
  return stableStringify([host, helperId, source, reqId]);
}

/**
 * Stable reviewed-content version for a queued permission request (#5261).
 *
 * Includes the source/host/helper/request logical identity and all reviewed
 * fields (`toolName`, `message`, `reason`, `toolInput`, `toolInputTruncated`),
 * while excluding receiver-derived timing (`createdAt`, `timeoutMs`) so
 * snapshot refreshes that recreate JS objects and drift `createdAt` preserve
 * in-flight guards, accepted-reply cleanup, and reviewed previews.
 */
export function permissionContentVersion(permission: PendingPermissionInfo): string {
  return stableStringify({
    logicalId: permissionLogicalId(permission),
    toolName: permission.toolName,
    message: permission.message ?? null,
    reason: permission.reason ?? null,
    toolInputTruncated: permission.toolInputTruncated
      ? { originalBytes: permission.toolInputTruncated.originalBytes }
      : null,
    toolInput: permission.toolInput ?? null,
  });
}
