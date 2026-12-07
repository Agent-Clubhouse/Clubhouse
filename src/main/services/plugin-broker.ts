/**
 * Main-process `PluginBroker` core (#4939 step 3).
 *
 * DORMANT BY DEFAULT: built and tested in step 3, but unreachable in production
 * (`PLUGIN_BROKER_DORMANT_BY_DEFAULT = true`, empty method registry, no
 * production call site mints ports). Step 4 wires isolated plugin loading.
 *
 * Security invariants:
 * - Identity comes strictly from the `port1 -> pluginId` binding minted in main.
 *   Any `pluginId` field carried in a request is stripped/ignored.
 * - Default-deny method registry: unregistered methods are always refused.
 * - Host-management channels and approval-answering methods are structurally
 *   forbidden from registration (human-only approvals invariant).
 * - Permission checks enforce `PERMISSION_HIERARCHY` prerequisites: requiring
 *   permission `p` requires `p` AND every ancestor in
 *   `getRequiredParentPermissions(p)`. A parent NEVER satisfies a child.
 * - Liveness reads existing main-process state only (never mutates settings):
 *   safe mode off, external plugins switch on, trusted manifest present,
 *   plugin enabled (app-level, plus project-level when project-scoped), and
 *   not `pending-approval`.
 * - Revocation tears down active ports on disable, uninstall, update,
 *   pending-approval, external-plugins-off, or safe mode.
 * - Per-plugin rate limits and request/response payload size limits.
 * - Structured refusal logs contain ONLY closed reason/code metadata (never
 *   keys, file paths, parameter values, request IDs, or untrusted strings).
 */
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import * as electron from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { isValidPluginId } from '../../shared/manifest-validator';
import {
  getRequiredParentPermissions,
  type PluginManifest,
  type PluginPermission,
} from '../../shared/plugin-types';
import {
  estimateBrokerPayloadBytes,
  extractSafeRequestId,
  isForbiddenBrokerMethodName,
  isOwnPluginNamespace,
  isReservedPluginNamespace,
  parsePluginBrokerHostForwardReply,
  parsePluginBrokerRequestEnvelope,
  PLUGIN_BROKER_ERROR_MESSAGES,
  PLUGIN_BROKER_LIMITS,
  PLUGIN_BROKER_PROTOCOL_VERSION,
  type PluginBrokerErrorCode,
  type PluginBrokerErrorResponse,
  type PluginBrokerEventMessage,
  type PluginBrokerHostForwardRequest,
  type PluginBrokerResponse,
  type PluginBrokerRevokedEvent,
  type PluginBrokerRevokeReason,
  type PluginBrokerSuccessResponse,
} from '../../shared/plugin-broker-protocol';
import { appLog } from './log-service';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import { getGlobalPluginDataDir } from './plugin-storage';
import * as safeMode from './safe-mode';
import { onSafeModeActivated } from './safe-mode-events';

/**
 * Internal dormancy gate for step 3 (#4939).
 * Not exposed in Settings or any persisted configuration file.
 * Step 4 replaces this gate when isolated plugin loading ships.
 */
export const PLUGIN_BROKER_DORMANT_BY_DEFAULT = true;

export type PluginBrokerRefusalReason =
  | 'broker_disabled'
  | 'port_revoked'
  | 'rate_limited'
  | 'payload_too_large'
  | 'invalid_envelope'
  | 'invalid_params'
  | 'safe_mode'
  | 'external_plugins_disabled'
  | 'pending_approval'
  | 'unregistered'
  | 'plugin_disabled'
  | 'unknown_method'
  | 'permission_denied'
  | 'namespace_violation'
  | 'host_unavailable'
  | 'internal_error';

/** Minimal `MessagePortMain`-compatible interface for production and tests. */
export interface BrokerMessagePort {
  postMessage(message: unknown): void;
  start(): void;
  close(): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  removeListener?(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  removeListener?(event: 'close', listener: () => void): unknown;
}

export interface BrokerMessageChannel {
  readonly port1: BrokerMessagePort;
  readonly port2: BrokerMessagePort;
}

/** Minimal `WebContents`-compatible interface for host-only forward delivery. */
export interface HostForwardWebContents {
  readonly id: number;
  isDestroyed(): boolean;
  getType(): string;
  send(channel: string, ...args: unknown[]): void;
}

export type PluginBrokerMethodRoute = 'broker-main' | 'broker-host';

export interface PluginBrokerCallContext {
  /** Authenticated plugin ID derived strictly from the `port1` binding. */
  readonly pluginId: string;
  /** Optional project ID bound to this activation's port. */
  readonly projectId?: string;
  /** Unique activation ID for this minted port. */
  readonly activationId: string;
  /** Trusted main-process manifest snapshot at request time. */
  readonly manifest: PluginManifest;
  /**
   * Assert that `targetNamespace` belongs strictly to this port's plugin.
   * Throws `PluginBrokerNamespaceError` if `targetNamespace` names another
   * plugin, a reserved host namespace (`_system`, `_agentconfig*`), or an
   * invalid/traversal ID.
   */
  readonly assertOwnNamespace: (targetNamespace: string) => void;
  /**
   * Push a subscription event to the isolated plugin over this activation's port.
   * Returns false (without throwing) if the port is revoked or the payload exceeds
   * the response size budget.
   */
  readonly emitEvent: (channel: string, subscriptionId: string, payload: unknown) => boolean;
  /**
   * Register a cleanup callback that runs automatically if this port is revoked
   * or closed (e.g. to release OS file watchers held by this activation).
   */
  readonly onPortRevoked: (cleanup: () => void) => () => void;
}

export interface PluginBrokerMethodDefinition<TParams = unknown, TResult = unknown> {
  /** Unique broker method name (e.g. `storage.project.read`). */
  readonly method: string;
  /** Execution surface: direct in main (`broker-main`) or forwarded to trusted host (`broker-host`). */
  readonly route: PluginBrokerMethodRoute;
  /** Static manifest permission(s) required to invoke this method. */
  readonly permissions: readonly PluginPermission[];
  /** Optional conditional permissions derived from validated params. */
  readonly conditionalPermissions?: (params: TParams) => readonly PluginPermission[];
  /** Schema validator returning typed/sanitized params or throwing on invalid input. */
  readonly validateParams: (rawParams: unknown) => TParams;
  /** Main-process handler (required for `broker-main`, omitted for `broker-host`). */
  readonly handler?: (ctx: PluginBrokerCallContext, params: TParams) => TResult | Promise<TResult>;
  /**
   * `broker-host` only: how long to wait for the host's reply, overriding the
   * broker default. For methods that wait on a person (host dialogs) or on the
   * plugin's own command handler.
   */
  readonly hostForwardTimeoutMs?: number;
}

export interface PluginLivenessProvider {
  isSafeModeActive(): boolean;
  isExternalPluginsEnabled(): boolean;
  getManifest(pluginId: string): PluginManifest | undefined;
  isBuiltinPlugin(pluginId: string): boolean;
  isPluginEnabled(pluginId: string, projectId?: string): boolean;
  isPluginPendingApproval(pluginId: string): boolean;
}

export interface MintPluginPortOptions {
  readonly pluginId: string;
  readonly projectId?: string;
  readonly activationId?: string;
}

export interface MintedPluginPort {
  /** The `port2` end to relay once to the isolated plugin runtime frame. */
  readonly port: BrokerMessagePort;
  readonly activationId: string;
  /** Revoke this specific port binding. */
  readonly revoke: (reason?: PluginBrokerRevokeReason) => boolean;
}

export interface PluginBrokerOptions {
  /**
   * Internal enable switch. Defaults to `false` (`!PLUGIN_BROKER_DORMANT_BY_DEFAULT`)
   * so production instances stay dormant until step 4.
   */
  readonly enabled?: boolean;
  readonly maxRequestBytes?: number;
  readonly maxResponseBytes?: number;
  readonly maxPayloadDepth?: number;
  readonly rateLimitMaxRequests?: number;
  readonly rateLimitWindowMs?: number;
  readonly hostForwardTimeoutMs?: number;
  readonly maxPendingHostForwards?: number;
  readonly maxPendingHostForwardsPerPlugin?: number;
  readonly now?: () => number;
  readonly createChannel?: () => BrokerMessageChannel;
  readonly getHostWebContents?: () => HostForwardWebContents | null;
  readonly liveness?: Partial<PluginLivenessProvider>;
}

export class PluginBrokerError extends Error {
  readonly code: PluginBrokerErrorCode;
  readonly reason: PluginBrokerRefusalReason;

  constructor(code: PluginBrokerErrorCode, reason: PluginBrokerRefusalReason, message?: string) {
    super(message ?? PLUGIN_BROKER_ERROR_MESSAGES[code]);
    this.name = 'PluginBrokerError';
    this.code = code;
    this.reason = reason;
  }
}

export class PluginBrokerNamespaceError extends PluginBrokerError {
  constructor() {
    super('namespace_violation', 'namespace_violation');
    this.name = 'PluginBrokerNamespaceError';
  }
}

interface PluginPortBinding {
  readonly port: BrokerMessagePort;
  readonly pluginId: string;
  readonly projectId?: string;
  readonly activationId: string;
  revoked: boolean;
  readonly revocationCleanups: Set<() => void>;
  onMessage?: (event: { data: unknown }) => void;
  onClose?: () => void;
}

interface PendingHostForward {
  readonly requestId: string;
  readonly hostWebContentsId: number;
  readonly pluginId: string;
  readonly port: BrokerMessagePort;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: PluginBrokerError) => void;
}

const VALID_METHOD_NAME_REGEX = /^[a-zA-Z][a-zA-Z0-9._-]*$/;

/**
 * Check whether `manifest` satisfies `required`, honouring `PERMISSION_HIERARCHY`
 * parent prerequisites.
 *
 * Security invariant:
 * - A parent permission NEVER satisfies a child permission (e.g. having
 *   `agents` never grants `agents.free-agent-mode`; having `files` never
 *   grants `files.external` or `files.watch`).
 * - Requiring permission `p` requires `p` itself AND every ancestor returned by
 *   `getRequiredParentPermissions(p)`.
 * - Requiring a root/parent permission `parent` is satisfied by `parent` alone.
 */
export function hasBrokerPermission(
  manifest: Pick<PluginManifest, 'permissions'>,
  required: PluginPermission,
): boolean {
  const perms = manifest.permissions;
  if (!Array.isArray(perms) || perms.length === 0) return false;
  const granted = new Set<PluginPermission>(perms);
  if (!granted.has(required)) return false;
  const requiredParents = getRequiredParentPermissions(required);
  return requiredParents.every((parent) => granted.has(parent));
}

function isSafeStorageKeySegment(segment: string): boolean {
  return segment.length > 0 && segment !== '.' && segment !== '..' && !/[/\\\0]/.test(segment);
}

function readSystemKvJson(key: string): unknown {
  if (!isSafeStorageKeySegment(key)) return undefined;
  const filePath = path.join(getGlobalPluginDataDir(), '_system', 'kv', `${key}.json`);
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    // telemetry-exempt: missing or unreadable persisted KV fails closed as disabled
    return undefined;
  }
}

function readPersistedExternalPluginsEnabled(): boolean {
  return readSystemKvJson('external-plugins-enabled') === true;
}

function readPersistedEnabledList(key: string): string[] | null {
  const value = readSystemKvJson(key);
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => typeof item === 'string');
}

function createElectronMessageChannel(): BrokerMessageChannel {
  const Ctor = (electron as unknown as {
    MessageChannelMain?: new () => BrokerMessageChannel;
  }).MessageChannelMain;
  if (typeof Ctor !== 'function') {
    throw new PluginBrokerError('internal_error', 'internal_error');
  }
  return new Ctor();
}

function getDefaultHostWebContents(): HostForwardWebContents | null {
  const bw = electron.BrowserWindow;
  if (!bw || typeof bw.getAllWindows !== 'function') return null;
  for (const win of bw.getAllWindows()) {
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) continue;
    const wc = (win as unknown as { webContents?: HostForwardWebContents }).webContents;
    if (!wc || typeof wc.isDestroyed !== 'function' || wc.isDestroyed()) continue;
    if (typeof wc.getType === 'function' && wc.getType() !== 'window') continue;
    if (typeof bw.fromWebContents === 'function' && !bw.fromWebContents(wc as never)) continue;
    return wc;
  }
  return null;
}

export class PluginBroker {
  private enabled: boolean;
  private readonly maxRequestBytes: number;
  private readonly maxResponseBytes: number;
  private readonly maxPayloadDepth: number;
  private readonly rateLimitMaxRequests: number;
  private readonly rateLimitWindowMs: number;
  private readonly hostForwardTimeoutMs: number;
  private readonly maxPendingHostForwards: number;
  private readonly maxPendingHostForwardsPerPlugin: number;
  private readonly now: () => number;
  private readonly createChannel: () => BrokerMessageChannel;
  private readonly getHostWebContents: () => HostForwardWebContents | null;
  private readonly liveness: PluginLivenessProvider;

  private readonly methods = new Map<string, PluginBrokerMethodDefinition<unknown, unknown>>();
  private readonly portBindings = new Map<BrokerMessagePort, PluginPortBinding>();
  private readonly portsByPlugin = new Map<string, Set<BrokerMessagePort>>();
  private readonly revokedPorts = new WeakSet<BrokerMessagePort>();
  private readonly rateLimitWindows = new Map<string, number[]>();
  private readonly pendingApprovalPlugins = new Set<string>();
  private readonly pendingHostForwards = new Map<string, PendingHostForward>();

  constructor(options: PluginBrokerOptions = {}) {
    this.enabled = options.enabled ?? !PLUGIN_BROKER_DORMANT_BY_DEFAULT;
    this.maxRequestBytes = options.maxRequestBytes ?? PLUGIN_BROKER_LIMITS.MAX_REQUEST_BYTES;
    this.maxResponseBytes = options.maxResponseBytes ?? PLUGIN_BROKER_LIMITS.MAX_RESPONSE_BYTES;
    this.maxPayloadDepth = options.maxPayloadDepth ?? PLUGIN_BROKER_LIMITS.MAX_PAYLOAD_DEPTH;
    this.rateLimitMaxRequests = options.rateLimitMaxRequests ?? PLUGIN_BROKER_LIMITS.RATE_LIMIT_MAX_REQUESTS;
    this.rateLimitWindowMs = options.rateLimitWindowMs ?? PLUGIN_BROKER_LIMITS.RATE_LIMIT_WINDOW_MS;
    this.hostForwardTimeoutMs = options.hostForwardTimeoutMs ?? PLUGIN_BROKER_LIMITS.HOST_FORWARD_TIMEOUT_MS;
    this.maxPendingHostForwards = options.maxPendingHostForwards ?? PLUGIN_BROKER_LIMITS.MAX_PENDING_HOST_FORWARDS;
    this.maxPendingHostForwardsPerPlugin = options.maxPendingHostForwardsPerPlugin
      ?? PLUGIN_BROKER_LIMITS.MAX_PENDING_HOST_FORWARDS_PER_PLUGIN;
    this.now = options.now ?? (() => Date.now());
    this.createChannel = options.createChannel ?? createElectronMessageChannel;
    this.getHostWebContents = options.getHostWebContents ?? getDefaultHostWebContents;

    const overrides = options.liveness ?? {};
    this.liveness = {
      isSafeModeActive: overrides.isSafeModeActive
        ?? (() => safeMode.isSafeModeActive() || process.env.CLUBHOUSE_SAFE_MODE === '1'),
      isExternalPluginsEnabled: overrides.isExternalPluginsEnabled
        ?? (() => readPersistedExternalPluginsEnabled()),
      getManifest: overrides.getManifest
        ?? ((pluginId) => pluginManifestRegistry.getManifest(pluginId)),
      isBuiltinPlugin: overrides.isBuiltinPlugin
        ?? ((pluginId) => pluginManifestRegistry.isBuiltinPluginId(pluginId)),
      isPluginEnabled: overrides.isPluginEnabled
        ?? ((pluginId, projectId) => {
          const appEnabled = readPersistedEnabledList('app-enabled');
          if (!appEnabled || !appEnabled.includes(pluginId)) return false;
          if (projectId !== undefined) {
            if (!isSafeStorageKeySegment(projectId)) return false;
            const projectEnabled = readPersistedEnabledList(`project-enabled-${projectId}`);
            if (!projectEnabled || !projectEnabled.includes(pluginId)) return false;
          }
          return true;
        }),
      isPluginPendingApproval: overrides.isPluginPendingApproval
        ?? ((pluginId) => this.pendingApprovalPlugins.has(pluginId)),
    };
  }

  /** Whether this broker instance accepts port minting and requests. */
  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Toggle broker availability (used by the unpackaged dev/E2E isolated runtime
   * gate in step 4; production stays dormant).
   */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  // ── Method registry ──────────────────────────────────────────────────

  registerMethod<TParams = unknown, TResult = unknown>(
    definition: PluginBrokerMethodDefinition<TParams, TResult>,
  ): void {
    const { method, route, handler } = definition;
    if (
      typeof method !== 'string'
      || method.length === 0
      || method.length > PLUGIN_BROKER_LIMITS.MAX_METHOD_NAME_LENGTH
      || !VALID_METHOD_NAME_REGEX.test(method)
    ) {
      throw new Error('Invalid broker method name');
    }
    if (isForbiddenBrokerMethodName(method)) {
      throw new Error('Method is structurally forbidden from PluginBroker registration');
    }
    if (this.methods.has(method)) {
      throw new Error('Broker method is already registered');
    }
    if (route === 'broker-main' && typeof handler !== 'function') {
      throw new Error('broker-main method requires a handler');
    }
    if (route === 'broker-host' && handler !== undefined) {
      throw new Error('broker-host method must not define a direct main handler');
    }
    if (
      definition.hostForwardTimeoutMs !== undefined
      && (route !== 'broker-host' || !Number.isFinite(definition.hostForwardTimeoutMs) || definition.hostForwardTimeoutMs <= 0)
    ) {
      throw new Error('hostForwardTimeoutMs must be a positive number on a broker-host method');
    }
    if (typeof definition.validateParams !== 'function') {
      throw new Error('Broker method requires a validateParams function');
    }
    this.methods.set(method, definition as PluginBrokerMethodDefinition<unknown, unknown>);
  }

  unregisterMethod(method: string): boolean {
    return this.methods.delete(method);
  }

  hasMethod(method: string): boolean {
    return this.methods.has(method);
  }

  listRegisteredMethods(): string[] {
    return Array.from(this.methods.keys()).sort();
  }

  // ── Port minting & revocation ────────────────────────────────────────

  mintPort(options: MintPluginPortOptions): MintedPluginPort {
    if (!this.enabled) {
      this.logRefusal({ code: 'broker_disabled', reason: 'broker_disabled' });
      throw new PluginBrokerError('broker_disabled', 'broker_disabled');
    }

    const { pluginId, projectId } = options;
    if (!isValidPluginId(pluginId) || isReservedPluginNamespace(pluginId)) {
      this.logRefusal({ code: 'namespace_violation', reason: 'namespace_violation' });
      throw new PluginBrokerError('namespace_violation', 'namespace_violation');
    }

    const liveness = this.checkLiveness(pluginId, projectId);
    if (!liveness.ok) {
      const reason = liveness.reason;
      this.logRefusal({ code: 'plugin_inactive', reason });
      throw new PluginBrokerError('plugin_inactive', reason);
    }

    const activationId = options.activationId ?? randomUUID();
    const { port1, port2 } = this.createChannel();
    const binding: PluginPortBinding = {
      port: port1,
      pluginId,
      projectId,
      activationId,
      revoked: false,
      revocationCleanups: new Set(),
    };

    const onMessage = (event: { data: unknown }) => {
      void this.handlePortMessage(port1, event?.data);
    };
    const onClose = () => {
      this.handlePortClosed(port1);
    };
    binding.onMessage = onMessage;
    binding.onClose = onClose;

    this.portBindings.set(port1, binding);
    let pluginPorts = this.portsByPlugin.get(pluginId);
    if (!pluginPorts) {
      pluginPorts = new Set<BrokerMessagePort>();
      this.portsByPlugin.set(pluginId, pluginPorts);
    }
    pluginPorts.add(port1);

    port1.on('message', onMessage);
    port1.on('close', onClose);
    port1.start();

    return {
      port: port2,
      activationId,
      revoke: (reason: PluginBrokerRevokeReason = 'manual') => this.revokePort(port1, reason),
    };
  }

  getActivePortCount(pluginId?: string): number {
    if (pluginId !== undefined) {
      return this.portsByPlugin.get(pluginId)?.size ?? 0;
    }
    return this.portBindings.size;
  }

  /** Return unique plugin IDs that currently hold at least one active port (optionally scoped to `projectId`). */
  getActivePluginIds(projectId?: string): string[] {
    if (projectId === undefined) {
      return Array.from(this.portsByPlugin.keys());
    }
    const ids = new Set<string>();
    for (const binding of this.portBindings.values()) {
      if (!binding.revoked && binding.projectId === projectId) {
        ids.add(binding.pluginId);
      }
    }
    return Array.from(ids);
  }

  getPendingHostForwardCount(pluginId?: string): number {
    if (pluginId === undefined) return this.pendingHostForwards.size;
    let count = 0;
    for (const pending of this.pendingHostForwards.values()) {
      if (pending.pluginId === pluginId) count++;
    }
    return count;
  }

  revokePort(port: BrokerMessagePort, reason: PluginBrokerRevokeReason = 'manual'): boolean {
    const binding = this.portBindings.get(port);
    if (!binding || binding.revoked) return false;

    binding.revoked = true;
    this.revokedPorts.add(port);
    this.runRevocationCleanups(binding);
    this.cleanupBinding(port);
    this.rejectPendingHostForwardsForPort(port);

    const revokedNotice: PluginBrokerRevokedEvent = {
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      type: 'revoked',
      reason,
    };
    try {
      port.postMessage(revokedNotice);
    } catch {
      // telemetry-exempt: best-effort revocation notice on a potentially already-closed port
    }

    if (binding.onMessage) port.removeListener?.('message', binding.onMessage);
    if (binding.onClose) port.removeListener?.('close', binding.onClose);

    try {
      port.close();
    } catch {
      // telemetry-exempt: best-effort port close during revocation
    }
    return true;
  }

  revokePlugin(pluginId: string, reason: PluginBrokerRevokeReason): number {
    const ports = this.portsByPlugin.get(pluginId);
    if (!ports || ports.size === 0) return 0;
    let revoked = 0;
    for (const port of Array.from(ports)) {
      if (this.revokePort(port, reason)) revoked++;
    }
    return revoked;
  }

  revokeAll(reason: PluginBrokerRevokeReason): number {
    let revoked = 0;
    for (const port of Array.from(this.portBindings.keys())) {
      if (this.revokePort(port, reason)) revoked++;
    }
    return revoked;
  }

  // ── Lifecycle hooks (for disable / uninstall / update / safe mode) ───

  onPluginDisabled(pluginId: string, projectId?: string): number {
    if (projectId === undefined) {
      return this.revokePlugin(pluginId, 'disabled');
    }
    const ports = this.portsByPlugin.get(pluginId);
    if (!ports || ports.size === 0) return 0;
    let revoked = 0;
    for (const port of Array.from(ports)) {
      const binding = this.portBindings.get(port);
      if (binding && binding.projectId === projectId && this.revokePort(port, 'disabled')) {
        revoked++;
      }
    }
    return revoked;
  }

  onPluginUninstalled(pluginId: string): number {
    this.pendingApprovalPlugins.delete(pluginId);
    this.rateLimitWindows.delete(pluginId);
    return this.revokePlugin(pluginId, 'uninstalled');
  }

  onPluginUpdated(pluginId: string): number {
    return this.revokePlugin(pluginId, 'updated');
  }

  onSafeModeActivated(): number {
    return this.revokeAll('safe_mode');
  }

  onExternalPluginsDisabled(): number {
    return this.revokeAll('external_disabled');
  }

  setPluginPendingApproval(pluginId: string, pending: boolean): number {
    if (pending) {
      this.pendingApprovalPlugins.add(pluginId);
      return this.revokePlugin(pluginId, 'pending_approval');
    }
    this.pendingApprovalPlugins.delete(pluginId);
    return 0;
  }

  // ── Host-only forward reply entry point ──────────────────────────────

  /**
   * Handle a reply from a trusted host `BrowserWindow` main frame over
   * `IPC.PLUGIN.BROKER_HOST_REPLY`.
   *
   * Dormant no-op when the broker is disabled. When enabled, matches only a
   * pending forward request dispatched to the exact same `senderWebContentsId`.
   */
  handleHostForwardReply(senderWebContentsId: number, rawReply: unknown): boolean {
    if (!this.enabled) return false;

    const reply = parsePluginBrokerHostForwardReply(rawReply);
    if (!reply) return false;

    const pending = this.pendingHostForwards.get(reply.requestId);
    if (!pending || pending.hostWebContentsId !== senderWebContentsId) {
      return false;
    }

    this.pendingHostForwards.delete(reply.requestId);
    clearTimeout(pending.timer);

    if (!reply.ok) {
      const code = reply.error?.code ?? 'internal_error';
      pending.reject(new PluginBrokerError(code, this.mapErrorCodeToReason(code)));
      return true;
    }

    const bytes = estimateBrokerPayloadBytes(reply.result, this.maxResponseBytes, this.maxPayloadDepth);
    if (bytes === null) {
      pending.reject(new PluginBrokerError('payload_too_large', 'payload_too_large'));
      return true;
    }

    pending.resolve(reply.result);
    return true;
  }

  // ── Port message processing ──────────────────────────────────────────

  /**
   * Process a single message arriving on a main-side `port1`.
   * Exported for direct unit testing of already-revoked / queued messages.
   */
  async handlePortMessage(port: BrokerMessagePort, rawData: unknown): Promise<PluginBrokerResponse | null> {
    const fallbackId = extractSafeRequestId(rawData);
    const binding = this.portBindings.get(port);

    // 1. Port identity & revocation check
    if (!binding || binding.revoked || this.revokedPorts.has(port)) {
      return this.respondError(port, fallbackId, 'port_revoked', 'port_revoked');
    }

    // 2. Dormancy gate
    if (!this.enabled) {
      return this.respondError(port, fallbackId, 'broker_disabled', 'broker_disabled');
    }

    // 3. Per-plugin rate limit (checked before expensive work)
    if (!this.consumeRateLimit(binding.pluginId)) {
      return this.respondError(port, fallbackId, 'rate_limited', 'rate_limited');
    }

    // 4. Request payload size limit (checked before schema/handlers)
    const requestBytes = estimateBrokerPayloadBytes(rawData, this.maxRequestBytes, this.maxPayloadDepth);
    if (requestBytes === null) {
      return this.respondError(port, fallbackId, 'payload_too_large', 'payload_too_large');
    }

    // 5. Envelope validation — strips any top-level extra fields (including `pluginId`)
    const request = parsePluginBrokerRequestEnvelope(rawData);
    if (!request) {
      return this.respondError(port, fallbackId, 'invalid_request', 'invalid_envelope');
    }

    // 6. Liveness gate against existing registry & state
    const liveness = this.checkLiveness(binding.pluginId, binding.projectId);
    if (!liveness.ok) {
      const reason = liveness.reason;
      const response = this.respondError(port, request.id, 'plugin_inactive', reason);
      if (reason === 'safe_mode') {
        this.revokeAll('safe_mode');
      } else if (reason === 'external_plugins_disabled') {
        this.revokeAll('external_disabled');
      } else if (reason === 'pending_approval') {
        this.revokePlugin(binding.pluginId, 'pending_approval');
      } else if (reason === 'plugin_disabled') {
        this.revokePlugin(binding.pluginId, 'disabled');
      } else if (reason === 'unregistered') {
        this.revokePlugin(binding.pluginId, 'uninstalled');
      }
      return response;
    }

    // 7. Default-deny method lookup
    const definition = this.methods.get(request.method);
    if (!definition) {
      return this.respondError(port, request.id, 'unknown_method', 'unknown_method');
    }

    // 8. Static permission check (honouring PERMISSION_HIERARCHY parent prerequisites)
    for (const perm of definition.permissions) {
      if (!hasBrokerPermission(liveness.manifest, perm)) {
        return this.respondError(port, request.id, 'permission_denied', 'permission_denied', {
          method: definition.method,
          permission: perm,
        });
      }
    }

    // 9. Schema validation of params
    let validatedParams: unknown;
    try {
      validatedParams = definition.validateParams(request.params);
    } catch {
      // telemetry-exempt: untrusted plugin params validation failure is recorded via structured refusal log
      return this.respondError(port, request.id, 'invalid_request', 'invalid_params', {
        method: definition.method,
      });
    }

    // 10. Conditional permission check (if declared)
    if (definition.conditionalPermissions) {
      let conditional: readonly PluginPermission[];
      try {
        conditional = definition.conditionalPermissions(validatedParams);
      } catch {
        // telemetry-exempt: conditional permission resolver failure is recorded via structured refusal log
        return this.respondError(port, request.id, 'internal_error', 'internal_error', {
          method: definition.method,
        });
      }
      for (const perm of conditional) {
        if (!hasBrokerPermission(liveness.manifest, perm)) {
          return this.respondError(port, request.id, 'permission_denied', 'permission_denied', {
            method: definition.method,
            permission: perm,
          });
        }
      }
    }

    // 11. Build authenticated call context (identity comes strictly from `binding.pluginId`)
    const ctx: PluginBrokerCallContext = {
      pluginId: binding.pluginId,
      ...(binding.projectId !== undefined ? { projectId: binding.projectId } : {}),
      activationId: binding.activationId,
      manifest: liveness.manifest,
      assertOwnNamespace: (targetNamespace: string) => {
        if (!isOwnPluginNamespace(binding.pluginId, targetNamespace)) {
          throw new PluginBrokerNamespaceError();
        }
      },
      emitEvent: (channel: string, subscriptionId: string, payload: unknown): boolean => {
        if (binding.revoked || !this.portBindings.has(port) || !this.enabled) {
          return false;
        }
        const message: PluginBrokerEventMessage = {
          v: PLUGIN_BROKER_PROTOCOL_VERSION,
          type: 'event',
          channel,
          subscriptionId,
          payload,
        };
        const bytes = estimateBrokerPayloadBytes(message, this.maxResponseBytes, this.maxPayloadDepth);
        if (bytes === null) {
          this.logRefusal({ code: 'payload_too_large', reason: 'payload_too_large', method: definition.method });
          return false;
        }
        try {
          port.postMessage(message);
          return true;
        } catch {
          // telemetry-exempt: port closed while emitting subscription event
          return false;
        }
      },
      onPortRevoked: (cleanup: () => void): (() => void) => {
        if (binding.revoked || !this.portBindings.has(port)) {
          try { cleanup(); } catch { /* telemetry-exempt: best-effort cleanup */ }
          return () => {};
        }
        binding.revocationCleanups.add(cleanup);
        return () => {
          binding.revocationCleanups.delete(cleanup);
        };
      },
    };

    // 12. Dispatch to main handler or host-only forward channel
    let result: unknown;
    try {
      if (definition.route === 'broker-main') {
        result = await definition.handler!(ctx, validatedParams);
      } else {
        result = await this.forwardToHost(binding, definition.method, validatedParams, definition.hostForwardTimeoutMs);
      }
    } catch (err) {
      // telemetry-exempt: broker refusals and handler failures are reported via structured refusal log
      if (binding.revoked || !this.portBindings.has(port)) {
        this.logRefusal({ code: 'port_revoked', reason: 'port_revoked', method: definition.method });
        return null;
      }
      if (err instanceof PluginBrokerError) {
        return this.respondError(port, request.id, err.code, err.reason, {
          method: definition.method,
        });
      }
      return this.respondError(port, request.id, 'internal_error', 'internal_error', {
        method: definition.method,
      });
    }

    // 13. Re-verify port was not revoked while the async handler ran
    if (binding.revoked || !this.portBindings.has(port)) {
      this.logRefusal({ code: 'port_revoked', reason: 'port_revoked', method: definition.method });
      return null;
    }

    // 14. Response size budget check
    const responseBytes = estimateBrokerPayloadBytes(result, this.maxResponseBytes, this.maxPayloadDepth);
    if (responseBytes === null) {
      return this.respondError(port, request.id, 'payload_too_large', 'payload_too_large', {
        method: definition.method,
      });
    }

    const response: PluginBrokerSuccessResponse = {
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      type: 'response',
      id: request.id,
      ok: true,
      result,
    };
    this.safePost(port, response);
    return response;
  }

  // ── Internal helpers ─────────────────────────────────────────────────

  private checkLiveness(
    pluginId: string,
    projectId?: string,
  ):
    | { readonly ok: true; readonly manifest: PluginManifest; readonly reason?: undefined }
    | { readonly ok: false; readonly reason: PluginBrokerRefusalReason; readonly manifest?: undefined } {
    if (this.liveness.isSafeModeActive()) {
      return { ok: false, reason: 'safe_mode' };
    }
    if (!this.liveness.isBuiltinPlugin(pluginId) && !this.liveness.isExternalPluginsEnabled()) {
      return { ok: false, reason: 'external_plugins_disabled' };
    }
    if (this.liveness.isPluginPendingApproval(pluginId)) {
      return { ok: false, reason: 'pending_approval' };
    }
    const manifest = this.liveness.getManifest(pluginId);
    if (!manifest) {
      return { ok: false, reason: 'unregistered' };
    }
    if (!this.liveness.isPluginEnabled(pluginId, projectId)) {
      return { ok: false, reason: 'plugin_disabled' };
    }
    return { ok: true, manifest };
  }

  private consumeRateLimit(pluginId: string): boolean {
    const now = this.now();
    const cutoff = now - this.rateLimitWindowMs;
    const timestamps = this.rateLimitWindows.get(pluginId) ?? [];

    let firstValid = 0;
    while (firstValid < timestamps.length && timestamps[firstValid] <= cutoff) {
      firstValid++;
    }
    const active = firstValid > 0 ? timestamps.slice(firstValid) : timestamps;

    if (active.length >= this.rateLimitMaxRequests) {
      this.rateLimitWindows.set(pluginId, active);
      return false;
    }

    active.push(now);
    this.rateLimitWindows.set(pluginId, active);
    return true;
  }

  private forwardToHost(
    binding: PluginPortBinding,
    method: string,
    params: unknown,
    timeoutMs: number = this.hostForwardTimeoutMs,
  ): Promise<unknown> {
    if (this.pendingHostForwards.size >= this.maxPendingHostForwards) {
      return Promise.reject(new PluginBrokerError('host_unavailable', 'host_unavailable'));
    }
    // Per-plugin cap (all of the plugin's ports), so one plugin cannot hold every global slot.
    let pendingForPlugin = 0;
    for (const pending of this.pendingHostForwards.values()) {
      if (pending.pluginId === binding.pluginId) pendingForPlugin++;
    }
    if (pendingForPlugin >= this.maxPendingHostForwardsPerPlugin) {
      return Promise.reject(new PluginBrokerError('host_unavailable', 'host_unavailable'));
    }

    const hostWebContents = this.getHostWebContents();
    if (
      !hostWebContents
      || hostWebContents.isDestroyed()
      || hostWebContents.getType() !== 'window'
    ) {
      return Promise.reject(new PluginBrokerError('host_unavailable', 'host_unavailable'));
    }

    const requestId = randomUUID();
    const payload: PluginBrokerHostForwardRequest = {
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      requestId,
      pluginId: binding.pluginId,
      ...(binding.projectId !== undefined ? { projectId: binding.projectId } : {}),
      method,
      params,
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingHostForwards.delete(requestId);
        reject(new PluginBrokerError('host_unavailable', 'host_unavailable'));
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();

      this.pendingHostForwards.set(requestId, {
        requestId,
        hostWebContentsId: hostWebContents.id,
        pluginId: binding.pluginId,
        port: binding.port,
        timer,
        resolve,
        reject,
      });

      try {
        hostWebContents.send(IPC.PLUGIN.BROKER_HOST_REQUEST, payload);
      } catch {
        // telemetry-exempt: send failure on destroyed host window rejects through structured host_unavailable refusal
        clearTimeout(timer);
        this.pendingHostForwards.delete(requestId);
        reject(new PluginBrokerError('host_unavailable', 'host_unavailable'));
      }
    });
  }

  private handlePortClosed(port: BrokerMessagePort): void {
    const binding = this.portBindings.get(port);
    if (binding) {
      binding.revoked = true;
      this.runRevocationCleanups(binding);
      if (binding.onMessage) port.removeListener?.('message', binding.onMessage);
      if (binding.onClose) port.removeListener?.('close', binding.onClose);
    }
    this.revokedPorts.add(port);
    this.cleanupBinding(port);
    this.rejectPendingHostForwardsForPort(port);
  }

  private runRevocationCleanups(binding: PluginPortBinding): void {
    if (binding.revocationCleanups.size === 0) return;
    const cleanups = Array.from(binding.revocationCleanups);
    binding.revocationCleanups.clear();
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // telemetry-exempt: best-effort resource cleanup on port revocation
      }
    }
  }

  private rejectPendingHostForwardsForPort(port: BrokerMessagePort): void {
    for (const [requestId, pending] of Array.from(this.pendingHostForwards.entries())) {
      if (pending.port !== port) continue;
      clearTimeout(pending.timer);
      this.pendingHostForwards.delete(requestId);
      pending.reject(new PluginBrokerError('port_revoked', 'port_revoked'));
    }
  }

  private cleanupBinding(port: BrokerMessagePort): void {
    const binding = this.portBindings.get(port);
    if (!binding) return;
    this.portBindings.delete(port);
    const set = this.portsByPlugin.get(binding.pluginId);
    if (set) {
      set.delete(port);
      if (set.size === 0) this.portsByPlugin.delete(binding.pluginId);
    }
  }

  private mapErrorCodeToReason(code: PluginBrokerErrorCode): PluginBrokerRefusalReason {
    switch (code) {
      case 'invalid_request': return 'invalid_params';
      case 'unknown_method': return 'unknown_method';
      case 'permission_denied': return 'permission_denied';
      case 'plugin_inactive': return 'plugin_disabled';
      case 'port_revoked': return 'port_revoked';
      case 'namespace_violation': return 'namespace_violation';
      case 'rate_limited': return 'rate_limited';
      case 'payload_too_large': return 'payload_too_large';
      case 'host_unavailable': return 'host_unavailable';
      case 'broker_disabled': return 'broker_disabled';
      default: return 'internal_error';
    }
  }

  /**
   * Structured refusal log following the `assertPluginDataAccess` rule:
   * NEVER log request IDs, keys, paths, values, spoofed plugin IDs, or
   * arbitrary/unknown method names.
   */
  private logRefusal(meta: {
    code: PluginBrokerErrorCode;
    reason: PluginBrokerRefusalReason;
    method?: string;
    permission?: PluginPermission;
  }): void {
    const safeMeta: Record<string, string> = {
      code: meta.code,
      reason: meta.reason,
    };
    if (meta.method && this.methods.has(meta.method)) {
      safeMeta.method = meta.method;
    }
    if (meta.permission) {
      safeMeta.permission = meta.permission;
    }
    appLog('core:plugins', 'warn', 'Plugin broker request refused', {
      meta: safeMeta,
    });
  }

  private respondError(
    port: BrokerMessagePort,
    id: string | null,
    code: PluginBrokerErrorCode,
    reason: PluginBrokerRefusalReason,
    extra?: { method?: string; permission?: PluginPermission },
  ): PluginBrokerErrorResponse | null {
    this.logRefusal({
      code,
      reason,
      method: extra?.method,
      permission: extra?.permission,
    });

    if (id === null) return null;

    const response: PluginBrokerErrorResponse = {
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      type: 'response',
      id,
      ok: false,
      error: {
        code,
        message: PLUGIN_BROKER_ERROR_MESSAGES[code],
      },
    };
    this.safePost(port, response);
    return response;
  }

  private safePost(port: BrokerMessagePort, message: PluginBrokerResponse): void {
    try {
      port.postMessage(message);
    } catch {
      // telemetry-exempt: port closed between dispatch and response write
    }
  }
}

/**
 * Process-wide `PluginBroker` instance.
 * Remains DORMANT (`enabled: false`) in production; activated only when the
 * unpackaged dev/E2E isolated runtime gate is enabled (#4939 step 4).
 */
export const pluginBroker = new PluginBroker();

onSafeModeActivated(() => {
  pluginBroker.onSafeModeActivated();
});
