/**
 * Wire protocol and shared validation primitives for `PluginBroker` (#4939 step 3).
 *
 * Renderer-safe (no Electron or Node runtime imports). Defines the versioned
 * MessagePort request/response envelopes, host-forward channel envelopes,
 * payload size estimation, namespace guards, and structural invariants
 * (including the human-only approvals rule from `docs/plugin-isolation.md`).
 */
import { isValidPluginId } from './manifest-validator';
import { isHostOnlyPluginManagementChannel } from './plugin-ipc-classification';

export const PLUGIN_BROKER_PROTOCOL_VERSION = 1 as const;

export const PLUGIN_BROKER_ERROR_CODES = [
  'invalid_request',
  'unknown_method',
  'permission_denied',
  'plugin_inactive',
  'port_revoked',
  'namespace_violation',
  'rate_limited',
  'payload_too_large',
  'host_unavailable',
  'broker_disabled',
  'internal_error',
] as const;

export type PluginBrokerErrorCode = (typeof PLUGIN_BROKER_ERROR_CODES)[number];

const ERROR_CODE_SET = new Set<string>(PLUGIN_BROKER_ERROR_CODES);

export function isPluginBrokerErrorCode(value: unknown): value is PluginBrokerErrorCode {
  return typeof value === 'string' && ERROR_CODE_SET.has(value);
}

export type PluginBrokerRevokeReason =
  | 'disabled'
  | 'uninstalled'
  | 'updated'
  | 'safe_mode'
  | 'external_disabled'
  | 'pending_approval'
  | 'replaced'
  | 'watchdog'
  | 'shutdown'
  | 'manual';

export const PLUGIN_BROKER_LIMITS = {
  /** Maximum estimated UTF-8 bytes for an incoming plugin broker request. */
  MAX_REQUEST_BYTES: 256 * 1024,
  /** Maximum estimated UTF-8 bytes for an outgoing plugin broker response. */
  MAX_RESPONSE_BYTES: 1024 * 1024,
  /** Maximum requests per plugin within one sliding rate-limit window. */
  RATE_LIMIT_MAX_REQUESTS: 120,
  /** Sliding rate-limit window duration in milliseconds. */
  RATE_LIMIT_WINDOW_MS: 10_000,
  /** Timeout for host-renderer replies to forwarded `broker-host` methods. */
  HOST_FORWARD_TIMEOUT_MS: 15_000,
  /** Maximum concurrent in-flight host-forwarded requests across all plugins. */
  MAX_PENDING_HOST_FORWARDS: 64,
  /**
   * Maximum in-flight host-forwarded requests for one plugin (across its ports),
   * so one plugin holding long waits (dialogs, commands) cannot starve the rest.
   */
  MAX_PENDING_HOST_FORWARDS_PER_PLUGIN: 8,
  /** Maximum length of a broker method name. */
  MAX_METHOD_NAME_LENGTH: 128,
  /** Maximum length of a request correlation ID. */
  MAX_REQUEST_ID_LENGTH: 128,
  /** Maximum nesting depth inspected during payload size estimation. */
  MAX_PAYLOAD_DEPTH: 32,
} as const;

/**
 * Request sent by an isolated plugin over its `MessagePort` to `PluginBroker`.
 *
 * Intentionally carries NO `pluginId` field: plugin identity is bound solely
 * to the main-process `port1` handle. Any `pluginId` property smuggled on the
 * wire is ignored during envelope parsing.
 */
export interface PluginBrokerRequest {
  readonly v: typeof PLUGIN_BROKER_PROTOCOL_VERSION;
  readonly type: 'request';
  readonly id: string;
  readonly method: string;
  readonly params?: unknown;
}

export interface PluginBrokerErrorPayload {
  readonly code: PluginBrokerErrorCode;
  readonly message: string;
}

export interface PluginBrokerSuccessResponse {
  readonly v: typeof PLUGIN_BROKER_PROTOCOL_VERSION;
  readonly type: 'response';
  readonly id: string;
  readonly ok: true;
  readonly result: unknown;
}

export interface PluginBrokerErrorResponse {
  readonly v: typeof PLUGIN_BROKER_PROTOCOL_VERSION;
  readonly type: 'response';
  readonly id: string;
  readonly ok: false;
  readonly error: PluginBrokerErrorPayload;
}

export type PluginBrokerResponse = PluginBrokerSuccessResponse | PluginBrokerErrorResponse;

/** Best-effort notification posted on a port immediately before main closes it. */
export interface PluginBrokerRevokedEvent {
  readonly v: typeof PLUGIN_BROKER_PROTOCOL_VERSION;
  readonly type: 'revoked';
  readonly reason: PluginBrokerRevokeReason;
}

/** Main -> isolated plugin push event for broker-managed subscriptions (e.g. file watchers). */
export interface PluginBrokerEventMessage {
  readonly v: typeof PLUGIN_BROKER_PROTOCOL_VERSION;
  readonly type: 'event';
  readonly channel: string;
  readonly subscriptionId: string;
  readonly payload: unknown;
}

/**
 * Main -> trusted host renderer message for `broker-host` methods.
 * `pluginId` is stamped exclusively by main from the `port1` binding.
 */
export interface PluginBrokerHostForwardRequest {
  readonly v: typeof PLUGIN_BROKER_PROTOCOL_VERSION;
  readonly requestId: string;
  readonly pluginId: string;
  readonly projectId?: string;
  readonly method: string;
  readonly params: unknown;
}

/** Trusted host renderer -> main reply for a forwarded `broker-host` request. */
export interface PluginBrokerHostForwardReply {
  readonly v: typeof PLUGIN_BROKER_PROTOCOL_VERSION;
  readonly requestId: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: PluginBrokerErrorPayload;
}

/** Static, value-free error messages returned over plugin ports. */
export const PLUGIN_BROKER_ERROR_MESSAGES: Readonly<Record<PluginBrokerErrorCode, string>> = {
  invalid_request: 'Invalid broker request',
  unknown_method: 'Broker method not allowed',
  permission_denied: 'Permission denied',
  plugin_inactive: 'Plugin is not active',
  port_revoked: 'Plugin port has been revoked',
  namespace_violation: 'Namespace access refused',
  rate_limited: 'Rate limit exceeded',
  payload_too_large: 'Payload exceeds size limit',
  host_unavailable: 'Host renderer unavailable',
  broker_disabled: 'Plugin broker is disabled',
  internal_error: 'Broker request failed',
};

const METHOD_NAME_REGEX = /^[a-zA-Z][a-zA-Z0-9._-]*$/;

/**
 * Exact host approval / permission-resolution channels that must never be
 * registered on `PluginBroker` (human-only approvals invariant, #4939).
 */
const FORBIDDEN_APPROVAL_METHOD_NAMES = new Set<string>([
  'agent:resolve-pending-permission',
  'agent:answer-grant-request',
  'agent:approve-helper-start',
  'agent:decline-helper-start',
  'agent:report-dispose-decision',
  'chat:respond-permission',
  'chat:answer-question',
  'annex-client:respond-permission',
  'annex-client:chat-answer',
  'annex-client:helper-answer',
]);

/**
 * Structural name patterns for approval/grant resolution methods that must
 * never enter the broker table. Note that `ui.showApprovalDialog` and
 * `ui.showConfirm` (host-rendered dialogs resolved only by human clicks) do
 * not match these resolution patterns.
 */
const FORBIDDEN_APPROVAL_METHOD_PATTERNS: readonly RegExp[] = [
  /(?:^|[.:_-])(respond|resolve|answer|approve|decline)[.:_-]?(pending[.:_-]?)?(permission|approval|grant|helper[.:_-]?start|question)/i,
  /(?:^|[.:_-])(permission|approval|grant)[.:_-]?(respond|resolve|answer|approve|decline)/i,
];

/**
 * Returns true if `method` is structurally forbidden from ever being registered
 * on `PluginBroker` — either because it is a host-only plugin management
 * channel or because it violates the human-only approvals invariant.
 */
export function isForbiddenBrokerMethodName(method: string): boolean {
  if (!method || typeof method !== 'string') return true;
  if (isHostOnlyPluginManagementChannel(method)) return true;
  if (FORBIDDEN_APPROVAL_METHOD_NAMES.has(method)) return true;
  return FORBIDDEN_APPROVAL_METHOD_PATTERNS.some((pattern) => pattern.test(method));
}

/**
 * Returns true when `namespace` names a reserved host namespace (`_system`,
 * `_agentconfig*`, any underscore-prefixed ID) or contains path-traversal /
 * invalid plugin-ID characters.
 */
export function isReservedPluginNamespace(namespace: string): boolean {
  if (typeof namespace !== 'string' || namespace.length === 0) return true;
  if (namespace.startsWith('_')) return true;
  if (namespace === '.' || namespace === '..') return true;
  if (/[/\\\0]/.test(namespace)) return true;
  return !isValidPluginId(namespace);
}

/**
 * Returns true iff `targetNamespace` belongs strictly to `boundPluginId`.
 * Rejects reserved namespaces, path-traversal segments, and any other plugin's ID.
 */
export function isOwnPluginNamespace(boundPluginId: string, targetNamespace: string): boolean {
  if (!isValidPluginId(boundPluginId) || isReservedPluginNamespace(boundPluginId)) return false;
  if (isReservedPluginNamespace(targetNamespace)) return false;
  return targetNamespace === boundPluginId;
}

/**
 * Compute exact UTF-8 byte length of a JS string without relying on Node `Buffer`.
 */
function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      // Surrogate pair encodes as 4 UTF-8 bytes
      bytes += 4;
      i++;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Cycle-safe, depth-bounded UTF-8 byte estimator for untrusted broker payloads.
 *
 * Returns the estimated byte size if within `maxBytes` and `maxDepth`, or
 * `null` if the payload exceeds `maxBytes`, exceeds `maxDepth`, contains a
 * cycle, or includes non-serializable values (functions/symbols).
 */
export function estimateBrokerPayloadBytes(
  value: unknown,
  maxBytes: number,
  maxDepth: number = PLUGIN_BROKER_LIMITS.MAX_PAYLOAD_DEPTH,
): number | null {
  if (maxBytes < 0) return null;
  let total = 0;
  const ancestors = new Set<object>();

  const add = (n: number): boolean => {
    total += n;
    return total <= maxBytes;
  };

  const walk = (node: unknown, depth: number): boolean => {
    if (depth > maxDepth) return false;
    if (node === null) return add(4);
    if (node === undefined) return add(0);

    switch (typeof node) {
      case 'boolean':
        return add(node ? 4 : 5);
      case 'number':
        return add(8);
      case 'bigint':
        return add(node.toString().length + 2);
      case 'string':
        // Account for quotes + UTF-8 bytes
        return add(utf8ByteLength(node) + 2);
      case 'function':
      case 'symbol':
        return false;
      case 'object':
        break;
      default:
        return false;
    }

    const obj = node as object;
    if (obj instanceof ArrayBuffer) {
      return add(obj.byteLength);
    }
    if (ArrayBuffer.isView(obj)) {
      // Structured clone copies the entire backing buffer, not just the view slice.
      return add(Math.max(obj.byteLength, obj.buffer.byteLength));
    }
    if (obj instanceof Date) {
      return add(26);
    }

    if (ancestors.has(obj)) return false;
    ancestors.add(obj);
    try {
      if (Array.isArray(obj)) {
        if (!add(2)) return false;
        for (let i = 0; i < obj.length; i++) {
          if (i > 0 && !add(1)) return false;
          if (!walk(obj[i], depth + 1)) return false;
        }
        return true;
      }

      // Reject non-plain structured-cloneable objects (Map, Set, RegExp, Error,
      // SharedArrayBuffer, class instances, etc.) whose payload is hidden from Object.keys.
      if (!isPlainRecord(obj)) return false;

      if (!add(2)) return false;
      const keys = Object.keys(obj);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (!add(utf8ByteLength(k) + 4)) return false;
        if (!walk(obj[k], depth + 1)) return false;
      }
      return true;
    } finally {
      ancestors.delete(obj);
    }
  };

  return walk(value, 0) ? total : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validate and normalize an incoming port request envelope.
 *
 * Strips all extra top-level properties (including any caller-supplied
 * `pluginId`) so downstream code only ever sees `{ v, type, id, method, params }`.
 * Returns `null` if the envelope is malformed.
 */
export function parsePluginBrokerRequestEnvelope(raw: unknown): PluginBrokerRequest | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.v !== PLUGIN_BROKER_PROTOCOL_VERSION) return null;
  if (raw.type !== 'request') return null;

  const id = raw.id;
  if (typeof id !== 'string' || id.length === 0 || id.length > PLUGIN_BROKER_LIMITS.MAX_REQUEST_ID_LENGTH) {
    return null;
  }

  const method = raw.method;
  if (
    typeof method !== 'string'
    || method.length === 0
    || method.length > PLUGIN_BROKER_LIMITS.MAX_METHOD_NAME_LENGTH
    || !METHOD_NAME_REGEX.test(method)
  ) {
    return null;
  }

  return {
    v: PLUGIN_BROKER_PROTOCOL_VERSION,
    type: 'request',
    id,
    method,
    ...(raw.params !== undefined ? { params: raw.params } : {}),
  };
}

/**
 * Extract a safe correlation ID from a raw message solely for sending back an
 * error envelope when full envelope parsing or size checks fail.
 */
export function extractSafeRequestId(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = (raw as Record<string, unknown>).id;
  if (typeof id !== 'string' || id.length === 0 || id.length > PLUGIN_BROKER_LIMITS.MAX_REQUEST_ID_LENGTH) {
    return null;
  }
  return id;
}

/**
 * Validate a host-renderer reply to a forwarded `broker-host` request.
 */
export function parsePluginBrokerHostForwardReply(raw: unknown): PluginBrokerHostForwardReply | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.v !== PLUGIN_BROKER_PROTOCOL_VERSION) return null;

  const requestId = raw.requestId;
  if (
    typeof requestId !== 'string'
    || requestId.length === 0
    || requestId.length > PLUGIN_BROKER_LIMITS.MAX_REQUEST_ID_LENGTH
  ) {
    return null;
  }

  if (typeof raw.ok !== 'boolean') return null;

  if (raw.ok) {
    return {
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      requestId,
      ok: true,
      result: raw.result,
    };
  }

  const err = raw.error;
  if (!isPlainRecord(err) || !isPluginBrokerErrorCode(err.code) || typeof err.message !== 'string') {
    return null;
  }

  return {
    v: PLUGIN_BROKER_PROTOCOL_VERSION,
    requestId,
    ok: false,
    error: {
      code: err.code,
      message: PLUGIN_BROKER_ERROR_MESSAGES[err.code],
    },
  };
}
