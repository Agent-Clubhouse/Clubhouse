/**
 * In-frame `PluginAPI` SDK proxy for isolated community plugins (#4939 step 4).
 *
 * Runs inside the `clubhouse-plugin-sandbox://<opaque-id>` OOPIF with NO access
 * to `window.clubhouse`, Electron preload, Node, or host renderer stores.
 *
 * Guarantees:
 * - Exact key-set parity with `createPluginAPI()` for API versions 0.7, 0.8, and 0.9
 *   (including `storage.{project,projectLocal,global}.*`, `workspace.forPlugin()`,
 *   `workspace.forProject()`, `files.forRoot()`, `annex.*`, `mcp.*`, `context`,
 *   and legacy `hub` on 0.7/0.8 only).
 * - Preserves `unavailableAPIProxy` and `permissionDeniedProxy` semantics: reading a
 *   property never throws (keeping React 19 prop diffing safe); calling a denied
 *   member reports the violation and throws at call time.
 * - Never includes `pluginId` on broker requests — main derives identity solely
 *   from the latched `MessagePort` binding.
 * - Never exposes any approval-answering method (human-only approvals invariant).
 */
import * as React from 'react';
import type {
  AgentConfigAPI,
  AgentInfo,
  AgentsAPI,
  AnnexAPI,
  BadgesAPI,
  CanvasAPI,
  CanvasWidgetFilter,
  CanvasWidgetHandle,
  CommandsAPI,
  CompletedQuickAgentInfo,
  Disposable,
  EventsAPI,
  FileEvent,
  FilesAPI,
  GitAPI,
  LoggingAPI,
  McpAPI,
  NavigationAPI,
  PluginAgentDetailedStatus,
  PluginAPI,
  PluginContext,
  PluginContextInfo,
  PluginManifest,
  PluginOrchestratorInfo,
  PluginPermission,
  PluginRenderMode,
  PopoutState,
  ProcessAPI,
  ProjectAPI,
  ProjectInfo,
  ProjectsAPI,
  ScopedStorage,
  SettingsAPI,
  SoundsAPI,
  StorageAPI,
  TerminalAPI,
  ThemeAPI,
  ThemeInfo,
  UIAPI,
  WidgetsAPI,
  WorkspaceAPI,
  WorkspaceProjectAPI,
  WorkspaceReadonlyAPI,
} from '../../../shared/plugin-types';
import { getRequiredParentPermissions } from '../../../shared/plugin-types';
import {
  PLUGIN_BROKER_PROTOCOL_VERSION,
  type PluginBrokerEventMessage,
  type PluginBrokerRequest,
  type PluginBrokerResponse,
  type PluginBrokerRevokedEvent,
  type PluginBrokerRevokeReason,
} from '../../../shared/plugin-broker-protocol';
import { removedPluginFeatureMessage } from '../../../shared/removed-plugin-features';
import type { IsolatedPluginReadModelSnapshot } from '../../../shared/plugin-isolation-runtime-types';

/** Minimal browser `MessagePort` interface so both real OOPIFs and jsdom tests work cleanly. */
export interface IsolatedMessagePortLike {
  postMessage(message: unknown): void;
  start(): void;
  close(): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}

export class IsolatedBrokerClientError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'IsolatedBrokerClientError';
    this.code = code;
  }
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/**
 * RPC client over the single latched `MessagePort` bound to main's `PluginBroker`.
 * Deliberately carries NO `pluginId` in any outbound request.
 */
export class IsolatedBrokerClient {
  private readonly port: IsolatedMessagePortLike;
  private readonly pending = new Map<string, PendingCall>();
  private readonly eventListeners = new Map<string, (payload: unknown) => void>();
  private readonly onMessage: (event: { data: unknown }) => void;
  private seq = 0;
  private revoked = false;
  private revokeReason: PluginBrokerRevokeReason | null = null;

  constructor(port: IsolatedMessagePortLike) {
    this.port = port;
    this.onMessage = (event) => {
      this.handleMessage(event?.data);
    };
    this.port.addEventListener('message', this.onMessage);
    this.port.start();
  }

  isRevoked(): boolean {
    return this.revoked;
  }

  getRevokeReason(): PluginBrokerRevokeReason | null {
    return this.revokeReason;
  }

  call<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.revoked) {
      return Promise.reject(
        new IsolatedBrokerClientError('port_revoked', 'Plugin port has been revoked'),
      );
    }
    const id = `req-${++this.seq}`;
    const envelope: PluginBrokerRequest = {
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      type: 'request',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      try {
        this.port.postMessage(envelope);
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.revoked) return;
    const id = `ntf-${++this.seq}`;
    const envelope: PluginBrokerRequest = {
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      type: 'request',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    try {
      this.port.postMessage(envelope);
    } catch {
      // Fire-and-forget on a closed port is silently dropped.
    }
  }

  subscribe(
    channel: string,
    subscriptionId: string,
    listener: (payload: unknown) => void,
  ): () => void {
    if (this.revoked) return () => {};
    const key = `${channel}:${subscriptionId}`;
    this.eventListeners.set(key, listener);
    return () => {
      if (this.eventListeners.get(key) === listener) {
        this.eventListeners.delete(key);
      }
    };
  }

  close(): void {
    this.markRevoked('manual');
    this.port.removeEventListener('message', this.onMessage);
    try {
      this.port.close();
    } catch {
      // Already closed
    }
  }

  private handleMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as
      | Partial<PluginBrokerResponse>
      | Partial<PluginBrokerRevokedEvent>
      | Partial<PluginBrokerEventMessage>;
    if (msg.v !== PLUGIN_BROKER_PROTOCOL_VERSION) return;

    if (msg.type === 'revoked') {
      const revokedMsg = msg as Partial<PluginBrokerRevokedEvent>;
      this.markRevoked(revokedMsg.reason ?? 'manual');
      return;
    }

    if (msg.type === 'event') {
      const eventMsg = msg as Partial<PluginBrokerEventMessage>;
      if (typeof eventMsg.channel !== 'string' || typeof eventMsg.subscriptionId !== 'string') return;
      const listener = this.eventListeners.get(`${eventMsg.channel}:${eventMsg.subscriptionId}`);
      if (listener) {
        try {
          listener(eventMsg.payload);
        } catch {
          // Isolate plugin listener errors from broker port message pump.
        }
      }
      return;
    }

    if (msg.type === 'response') {
      const resp = msg as Partial<PluginBrokerResponse>;
      if (typeof resp.id !== 'string') return;
      const entry = this.pending.get(resp.id);
      if (!entry) return;
      this.pending.delete(resp.id);
      if (resp.ok) {
        entry.resolve((resp as { result?: unknown }).result);
      } else {
        const errPayload = (resp as { error?: { code?: string; message?: string } }).error;
        const code = errPayload?.code ?? 'internal_error';
        const message = errPayload?.message ?? 'Broker request failed';
        entry.reject(new IsolatedBrokerClientError(code, message));
      }
    }
  }

  private markRevoked(reason: PluginBrokerRevokeReason): void {
    if (this.revoked) return;
    this.revoked = true;
    this.revokeReason = reason;
    this.eventListeners.clear();
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.reject(new IsolatedBrokerClientError('port_revoked', 'Plugin port has been revoked'));
    }
  }
}

/** In-frame permission-scoped read-model backing synchronous PluginAPI getters and subscriptions. */
export class IsolatedReadModelStore {
  private snapshot: IsolatedPluginReadModelSnapshot;
  private readonly settingsListeners = new Set<(key: string, value: unknown) => void>();
  private readonly themeListeners = new Set<(theme: ThemeInfo) => void>();
  private readonly agentAnyListeners = new Set<() => void>();
  private readonly agentStatusListeners = new Set<(agentId: string, status: string, prevStatus: string) => void>();

  constructor(initial: Partial<IsolatedPluginReadModelSnapshot> = {}) {
    this.snapshot = {
      settings: initial.settings ? { ...initial.settings } : {},
      title: initial.title ?? '',
      popouts: initial.popouts ?? [],
      dataDir: initial.dataDir ?? '',
      workspaceRoot: initial.workspaceRoot ?? '',
      ...(initial.projects !== undefined ? { projects: initial.projects } : {}),
      ...(initial.activeProject !== undefined ? { activeProject: initial.activeProject } : {}),
      ...(initial.agents !== undefined ? { agents: initial.agents } : {}),
      ...(initial.completedAgents !== undefined ? { completedAgents: initial.completedAgents } : {}),
      ...(initial.detailedStatuses !== undefined ? { detailedStatuses: initial.detailedStatuses } : {}),
      ...(initial.orchestrators !== undefined ? { orchestrators: initial.orchestrators } : {}),
      ...(initial.commandBindings !== undefined ? { commandBindings: initial.commandBindings } : {}),
      ...(initial.theme !== undefined ? { theme: initial.theme } : {}),
      ...(initial.canvasWidgets !== undefined ? { canvasWidgets: initial.canvasWidgets } : {}),
      ...(initial.externalRoots !== undefined ? { externalRoots: initial.externalRoots } : {}),
      ...(initial.sharedWorkspaceRoots !== undefined ? { sharedWorkspaceRoots: initial.sharedWorkspaceRoots } : {}),
      ...(initial.projectWorkspaces !== undefined ? { projectWorkspaces: initial.projectWorkspaces } : {}),
    };
  }

  get(): IsolatedPluginReadModelSnapshot {
    return this.snapshot;
  }

  update(patch: Partial<IsolatedPluginReadModelSnapshot>): void {
    const prev = this.snapshot;
    this.snapshot = {
      ...prev,
      ...patch,
      settings: patch.settings ? { ...patch.settings } : prev.settings,
    };

    if (patch.settings) {
      const keys = new Set([...Object.keys(prev.settings), ...Object.keys(patch.settings)]);
      for (const k of keys) {
        if (prev.settings[k] !== patch.settings[k]) {
          for (const listener of this.settingsListeners) listener(k, patch.settings[k]);
        }
      }
    }

    if (patch.theme && patch.theme !== prev.theme) {
      for (const listener of this.themeListeners) listener(patch.theme);
    }

    if (patch.agents !== undefined || patch.detailedStatuses !== undefined) {
      if (patch.agents && prev.agents) {
        const prevById = new Map(prev.agents.map((a) => [a.id, a.status]));
        for (const agent of patch.agents) {
          const prevStatus = prevById.get(agent.id);
          if (prevStatus !== undefined && prevStatus !== agent.status) {
            for (const listener of this.agentStatusListeners) {
              listener(agent.id, agent.status, prevStatus);
            }
          }
        }
      }
      for (const listener of this.agentAnyListeners) listener();
    }
  }

  setSettingLocal(key: string, value: unknown): void {
    const prev = this.snapshot.settings[key];
    this.snapshot = {
      ...this.snapshot,
      settings: { ...this.snapshot.settings, [key]: value },
    };
    if (prev !== value) {
      for (const listener of this.settingsListeners) listener(key, value);
    }
  }

  onSettingsChange(cb: (key: string, value: unknown) => void): Disposable {
    this.settingsListeners.add(cb);
    return { dispose: () => { this.settingsListeners.delete(cb); } };
  }

  onThemeChange(cb: (theme: ThemeInfo) => void): Disposable {
    this.themeListeners.add(cb);
    return { dispose: () => { this.themeListeners.delete(cb); } };
  }

  onAgentsAnyChange(cb: () => void): Disposable {
    this.agentAnyListeners.add(cb);
    return { dispose: () => { this.agentAnyListeners.delete(cb); } };
  }

  onAgentStatusChange(cb: (agentId: string, status: string, prevStatus: string) => void): Disposable {
    this.agentStatusListeners.add(cb);
    return { dispose: () => { this.agentStatusListeners.delete(cb); } };
  }
}

/**
 * In-frame handlers for host-dispatched work (#4939 step 6): command handlers
 * the host runs from the palette, hotkeys or `commands.execute`, and host
 * events relayed after `events.on`. Handlers never leave the frame; the host
 * only knows the command or event name.
 */
export class IsolatedHostDispatch {
  private readonly commandHandlers = new Map<string, (...args: unknown[]) => void | Promise<void>>();
  private readonly eventHandlers = new Map<string, Set<(...args: unknown[]) => void>>();

  /** Set (or replace) the handler for `commandId`; the returned function removes it only if still current. */
  setCommand(commandId: string, handler: (...args: unknown[]) => void | Promise<void>): () => boolean {
    this.commandHandlers.set(commandId, handler);
    return () => {
      if (this.commandHandlers.get(commandId) !== handler) return false;
      this.commandHandlers.delete(commandId);
      return true;
    };
  }

  hasCommand(commandId: string): boolean {
    return this.commandHandlers.has(commandId);
  }

  async runCommand(commandId: string, args: readonly unknown[]): Promise<void> {
    const handler = this.commandHandlers.get(commandId);
    if (!handler) throw new Error(`Command not found: ${commandId}`);
    await handler(...args);
  }

  /** Add an event handler; returns `{ first, remove }` where `remove()` reports whether it was the last. */
  addEventHandler(event: string, handler: (...args: unknown[]) => void): { first: boolean; remove: () => boolean } {
    let set = this.eventHandlers.get(event);
    const first = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.eventHandlers.set(event, set);
    }
    set.add(handler);
    return {
      first,
      remove: () => {
        const current = this.eventHandlers.get(event);
        if (!current || !current.delete(handler)) return false;
        if (current.size > 0) return false;
        this.eventHandlers.delete(event);
        return true;
      },
    };
  }

  emitEvent(event: string, args: readonly unknown[]): void {
    const set = this.eventHandlers.get(event);
    if (!set) return;
    for (const handler of Array.from(set)) {
      try {
        handler(...args);
      } catch {
        // Isolate one plugin handler's error from the others, as the host event bus does.
      }
    }
  }

  clear(): void {
    this.commandHandlers.clear();
    this.eventHandlers.clear();
  }
}

export type IsolatedPermissionViolationHandler = (
  pluginId: string,
  permission: PluginPermission,
  apiName: string,
) => void;

export interface IsolatedPluginAPIDeps {
  readonly transport: Pick<IsolatedBrokerClient, 'call' | 'notify'>
    & Partial<Pick<IsolatedBrokerClient, 'subscribe'>>;
  readonly readModel?: IsolatedReadModelStore;
  readonly onPermissionViolation?: IsolatedPermissionViolationHandler;
  /** Holds command and event handlers the host dispatches into this frame. */
  readonly hostDispatch?: IsolatedHostDispatch;
}

/**
 * Mirrors `unavailableAPIProxy` in `plugin-api-shared.ts`:
 * safe for React 19 prop diffing on property read; throws at invocation time
 * (supporting both `api.git.status()` and nested namespaces like `api.storage.global.read()`).
 */
export function createUnavailableAPIProxy<T>(apiName: string, scope: string): T {
  const unavailable = function unavailable() {
    throw new Error(`api.${apiName} is not available for ${scope}-scoped plugins`);
  };
  const proxy: unknown = new Proxy(unavailable, {
    get(_t, prop) {
      if (typeof prop === 'symbol') return undefined;
      return proxy;
    },
  });
  return proxy as T;
}

/**
 * Mirrors `permissionDeniedProxy` in `plugin-api-shared.ts`:
 * safe for React 19 prop diffing on property read; reports the violation once
 * per `pluginId:permission` and throws the exact call-time denial error
 * (supporting both `api.git.status()` and nested namespaces like `api.storage.global.read()`).
 */
export function createPermissionDeniedProxy<T>(
  pluginId: string,
  permission: PluginPermission,
  apiName: string,
  onViolation?: IsolatedPermissionViolationHandler,
): T {
  const permissionDenied = function permissionDenied() {
    onViolation?.(pluginId, permission, apiName);
    throw new Error(`Plugin '${pluginId}' requires '${permission}' permission to use api.${apiName}`);
  };
  const proxy: unknown = new Proxy(permissionDenied, {
    get(_t, prop) {
      if (typeof prop === 'symbol') return undefined;
      return proxy;
    },
  });
  return proxy as T;
}

function hasIsolatedPermission(manifest: PluginManifest | undefined, perm: PluginPermission): boolean {
  if (!manifest || !Array.isArray(manifest.permissions)) return false;
  const granted = new Set<PluginPermission>(manifest.permissions);
  if (!granted.has(perm)) return false;
  return getRequiredParentPermissions(perm).every((parent) => granted.has(parent));
}

function makeSlotPlaceholder(slotName: string): React.ComponentType<Record<string, unknown>> {
  const SlotPlaceholder: React.FC<Record<string, unknown>> = () =>
    React.createElement('div', { 'data-clubhouse-isolated-slot': slotName });
  SlotPlaceholder.displayName = `IsolatedSlot(${slotName})`;
  return SlotPlaceholder;
}

const IsolatedEmptyState: UIAPI['EmptyState'] = (props) =>
  React.createElement(
    'div',
    { 'data-clubhouse-isolated-empty-state': 'true' },
    React.createElement('div', null, props.title),
    props.description ? React.createElement('div', null, props.description) : null,
  );

const IsolatedAgentAvatar: WidgetsAPI['AgentAvatar'] = (props) =>
  React.createElement('div', {
    'data-clubhouse-isolated-avatar': props.agentId,
    'data-size': props.size ?? 'sm',
  });

const ANNEX_ASYNC_METHODS = [
  'getSatellites',
  'scan',
  'connect',
  'disconnect',
  'retry',
  'getDiscovered',
  'pairWith',
  'forgetSatellite',
  'forgetAllSatellites',
  'agentSpawn',
  'agentKill',
  'agentWake',
  'agentCreateDurable',
  'agentDeleteDurable',
  'agentWorktreeStatus',
  'agentReorder',
  'ptyInput',
  'ptyResize',
  'ptySpawnShell',
  'ptyGetBuffer',
  'clipboardImage',
  'fileTree',
  'fileRead',
  'gitOperation',
  'canvasMutation',
  'sessionList',
  'sessionTranscript',
  'sessionSummary',
  'gpGet',
  'gpUpdate',
  'gpBulletinDigest',
  'gpBulletinTopic',
  'gpBulletinAll',
  'gpBulletinPost',
  'gpShoulderTap',
  'gpDeleteMessage',
  'gpDeleteTopic',
  'gpSetTopicProtection',
  'gpInjectMessage',
  'gpSetPolling',
] as const;

const ANNEX_SUBSCRIPTION_METHODS = [
  'onSatellitesChanged',
  'onDiscoveredChanged',
  'onSatelliteEvent',
] as const;

/**
 * Construct an isolated in-frame `PluginAPI` proxy with the exact key set of
 * `createPluginAPI()` for API versions 0.7, 0.8, and 0.9.
 */
export function createIsolatedPluginAPI(
  ctx: PluginContext,
  mode: PluginRenderMode | undefined,
  manifest: PluginManifest | undefined,
  deps: IsolatedPluginAPIDeps,
): PluginAPI {
  const boundCtx = Object.freeze({ ...ctx });
  const { transport } = deps;
  const hostDispatch = deps.hostDispatch ?? new IsolatedHostDispatch();
  const readModel = deps.readModel ?? new IsolatedReadModelStore({
    settings: boundCtx.settings,
    title: manifest?.name ?? boundCtx.pluginId,
  });

  // One-shot guard matching plugin-api-shared.ts
  const reportedViolations = new Set<string>();
  const reportViolation: IsolatedPermissionViolationHandler = (pluginId, permission, apiName) => {
    const key = `${pluginId}:${permission}`;
    if (reportedViolations.has(key)) return;
    reportedViolations.add(key);
    deps.onPermissionViolation?.(pluginId, permission, apiName);
  };

  const assertSubPermission = (permission: PluginPermission, apiName: string): void => {
    if (!hasIsolatedPermission(manifest, permission)) {
      reportViolation(boundCtx.pluginId, permission, apiName);
      throw new Error(`Plugin '${boundCtx.pluginId}' requires '${permission}' permission to use api.${apiName}`);
    }
  };

  const gated = <T>(
    scopeAvailable: boolean,
    scopeLabel: string,
    apiName: string,
    permission: PluginPermission,
    construct: () => T,
  ): T => {
    if (!scopeAvailable) return createUnavailableAPIProxy<T>(apiName, scopeLabel);
    if (!hasIsolatedPermission(manifest, permission)) {
      return createPermissionDeniedProxy<T>(boundCtx.pluginId, permission, apiName, reportViolation);
    }
    return construct();
  };

  const effectiveMode = mode || (boundCtx.scope === 'app' ? 'app' : 'project');
  const isDual = boundCtx.scope === 'dual';
  const projectAvailable = boundCtx.scope === 'project' || (isDual && effectiveMode === 'project');
  const apiVersion = manifest?.engine?.api ?? 0;
  const projectsAvailable = boundCtx.scope === 'app' || isDual || (boundCtx.scope === 'project' && apiVersion >= 0.8);
  const scopeLabel = effectiveMode === 'app' ? 'app' : boundCtx.scope;

  const contextInfo: PluginContextInfo = {
    mode: effectiveMode,
    projectId: boundCtx.projectId,
    projectPath: boundCtx.projectPath,
  };

  const makeScopedStorage = (scope: 'project' | 'projectLocal' | 'global'): ScopedStorage => ({
    read: (key: string) => transport.call(`storage.${scope}.read`, { key }),
    write: (key: string, value: unknown) => transport.call(`storage.${scope}.write`, { key, value }),
    delete: (key: string) => transport.call(`storage.${scope}.delete`, { key }),
    list: () => transport.call<string[]>(`storage.${scope}.list`, {}),
  });

  let watchSubSeq = 0;

  const startBrokerWatch = (
    channel: string,
    params: Record<string, unknown>,
    callback: (events: FileEvent[]) => void,
  ): Disposable => {
    const subscriptionId = `w-${++watchSubSeq}`;
    const unsubscribe = transport.subscribe?.(channel, subscriptionId, (payload) => {
      if (Array.isArray(payload)) {
        callback(payload as FileEvent[]);
      }
    });
    transport.notify(channel, { ...params, subscriptionId });
    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        unsubscribe?.();
        transport.notify(`${channel}.dispose`, { subscriptionId });
      },
    };
  };

  const makeFilesSurface = (externalRoot?: string): FilesAPI => {
    const scopeArg = externalRoot ? { root: externalRoot } : {};
    return {
      get dataDir(): string {
        if (externalRoot) {
          throw new Error('dataDir is not available on external root FilesAPI');
        }
        return readModel.get().dataDir;
      },
      readTree: (relativePath?: string, options?: unknown) =>
        transport.call('files.readTree', { ...scopeArg, relativePath, options }),
      readFile: (relativePath: string) =>
        transport.call<string>('files.readFile', { ...scopeArg, relativePath }),
      readBinary: (relativePath: string) =>
        transport.call<string>('files.readBinary', { ...scopeArg, relativePath }),
      writeFile: (relativePath: string, content: string) =>
        transport.call<void>('files.writeFile', { ...scopeArg, relativePath, content }),
      stat: (relativePath: string) =>
        transport.call('files.stat', { ...scopeArg, relativePath }),
      rename: (oldPath: string, newPath: string) =>
        transport.call<void>('files.rename', { ...scopeArg, oldPath, newPath }),
      copy: (sourcePath: string, destPath: string) =>
        transport.call<void>('files.copy', { ...scopeArg, sourcePath, destPath }),
      mkdir: (relativePath: string) =>
        transport.call<void>('files.mkdir', { ...scopeArg, relativePath }),
      delete: (relativePath: string) =>
        transport.call<void>('files.delete', { ...scopeArg, relativePath }),
      showInFolder: (relativePath: string) =>
        transport.call<void>('files.showInFolder', { ...scopeArg, relativePath }),
      forRoot: (rootName: string): FilesAPI => {
        if (externalRoot) {
          throw new Error('forRoot() cannot be called on an external root FilesAPI (no nesting)');
        }
        assertSubPermission('files.external', 'files.forRoot');
        const declared = manifest?.externalRoots?.some((r) => r.root === rootName);
        if (!declared) {
          throw new Error(`External root '${rootName}' is not declared in manifest.externalRoots`);
        }
        return makeFilesSurface(rootName);
      },
      watch: (glob: string, callback: (events: FileEvent[]) => void): Disposable => {
        if (externalRoot) {
          throw new Error('watch() is not available on external root FilesAPI');
        }
        assertSubPermission('files.watch', 'files.watch');
        return startBrokerWatch('files.watch', { glob }, callback);
      },
      search: (query: string, options?: unknown) =>
        transport.call('files.search', { ...scopeArg, query, options }),
    };
  };

  const makeWorkspaceForPlugin = (targetPluginId: string): WorkspaceReadonlyAPI => {
    assertSubPermission('workspace.cross-plugin', 'workspace.forPlugin');
    return {
      get root(): string {
        return readModel.get().sharedWorkspaceRoots?.[targetPluginId] ?? '';
      },
      readFile: (relativePath: string) =>
        transport.call<string>('workspace.forPlugin.readFile', { targetPluginId, relativePath }),
      stat: (relativePath: string) =>
        transport.call('workspace.forPlugin.stat', { targetPluginId, relativePath }),
      exists: (relativePath: string) =>
        transport.call<boolean>('workspace.forPlugin.exists', { targetPluginId, relativePath }),
      listDir: (relativePath?: string) =>
        transport.call('workspace.forPlugin.listDir', { targetPluginId, relativePath }),
      watch: (glob: string, callback: (events: FileEvent[]) => void): Disposable => {
        assertSubPermission('workspace.watch', 'workspace.forPlugin.watch');
        return startBrokerWatch('workspace.forPlugin.watch', { targetPluginId, glob }, callback);
      },
    };
  };

  const makeWorkspaceForProject = (targetProjectId: string): WorkspaceProjectAPI => {
    assertSubPermission('workspace.cross-project', 'workspace.forProject');
    return {
      get projectPath(): string {
        return readModel.get().projectWorkspaces?.[targetProjectId]?.projectPath ?? '';
      },
      get projectId(): string {
        return readModel.get().projectWorkspaces?.[targetProjectId]?.projectId ?? targetProjectId;
      },
      readFile: (relativePath: string) =>
        transport.call<string>('workspace.forProject.readFile', { targetProjectId, relativePath }),
      writeFile: (relativePath: string, content: string) =>
        transport.call<void>('workspace.forProject.writeFile', { targetProjectId, relativePath, content }),
      exists: (relativePath: string) =>
        transport.call<boolean>('workspace.forProject.exists', { targetProjectId, relativePath }),
      listDir: (relativePath?: string) =>
        transport.call('workspace.forProject.listDir', { targetProjectId, relativePath }),
      watch: (glob: string, callback: (events: FileEvent[]) => void): Disposable => {
        assertSubPermission('workspace.watch', 'workspace.forProject.watch');
        return startBrokerWatch('workspace.forProject.watch', { targetProjectId, glob }, callback);
      },
    };
  };

  const makeAnnexAPI = (): AnnexAPI => {
    const annexObj: Record<string, unknown> = {};
    for (const method of ANNEX_ASYNC_METHODS) {
      annexObj[method] = (...args: unknown[]) => transport.call(`annex.${method}`, { args });
    }
    for (const method of ANNEX_SUBSCRIPTION_METHODS) {
      annexObj[method] = (_cb: unknown): Disposable => {
        transport.notify(`annex.${method}`, {});
        return { dispose: () => { transport.notify(`annex.${method}.dispose`, {}); } };
      };
    }
    return annexObj as unknown as AnnexAPI;
  };

  const removedMcp: McpAPI = {
    contributeTools: () => Promise.reject(new Error(removedPluginFeatureMessage('MCP tools'))),
    removeTools: () => Promise.reject(new Error(removedPluginFeatureMessage('MCP tools'))),
    listContributedTools: () => Promise.reject(new Error(removedPluginFeatureMessage('MCP tools'))),
    onToolCall: (): Disposable => ({ dispose: () => {} }),
  };

  const api: PluginAPI = {
    project: gated<ProjectAPI>(
      projectAvailable && !!boundCtx.projectPath && !!boundCtx.projectId,
      scopeLabel,
      'project',
      'files',
      () => ({
        projectPath: boundCtx.projectPath!,
        projectId: boundCtx.projectId!,
        readFile: (relativePath: string) => transport.call<string>('project.readFile', { relativePath }),
        writeFile: (relativePath: string, content: string) =>
          transport.call<void>('project.writeFile', { relativePath, content }),
        deleteFile: (relativePath: string) => transport.call<void>('project.deleteFile', { relativePath }),
        fileExists: (relativePath: string) => transport.call<boolean>('project.fileExists', { relativePath }),
        listDirectory: (relativePath?: string) => transport.call('project.listDirectory', { relativePath }),
      }),
    ),

    projects: gated<ProjectsAPI>(
      projectsAvailable,
      'project',
      'projects',
      'projects',
      () => ({
        list: (): ProjectInfo[] => [...(readModel.get().projects ?? [])],
        getActive: (): ProjectInfo | null => readModel.get().activeProject ?? null,
      }),
    ),

    git: gated<GitAPI>(
      projectAvailable && !!boundCtx.projectPath,
      scopeLabel,
      'git',
      'git',
      () => ({
        status: () => transport.call('git.status', {}),
        log: (limit?: number) => transport.call('git.log', { limit }),
        currentBranch: (subPath?: string) => transport.call<string>('git.currentBranch', { subPath }),
        diff: (filePath: string, staged?: boolean) => transport.call<string>('git.diff', { filePath, staged }),
      }),
    ),

    storage: gated<StorageAPI>(
      true,
      scopeLabel,
      'storage',
      'storage',
      () => ({
        project: makeScopedStorage('project'),
        projectLocal: makeScopedStorage('projectLocal'),
        global: makeScopedStorage('global'),
      }),
    ),

    ui: gated<UIAPI>(
      true,
      scopeLabel,
      'ui',
      'notifications',
      () => ({
        EmptyState: IsolatedEmptyState,
        showNotice: (message: string) => { transport.notify('ui.showNotice', { message }); },
        showError: (message: string) => { transport.notify('ui.showError', { message }); },
        showConfirm: (message: string, options?: unknown) =>
          transport.call<boolean>('ui.showConfirm', options === undefined ? { message } : { message, options }),
        showInput: (prompt: string, defaultValue?: string) =>
          transport.call<string | null>('ui.showInput', { prompt, defaultValue }),
        showApprovalDialog: (options: unknown) =>
          transport.call('ui.showApprovalDialog', { options }),
        openExternalUrl: (url: string) => transport.call<void>('ui.openExternalUrl', { url }),
      }),
    ),

    commands: gated<CommandsAPI>(
      true,
      scopeLabel,
      'commands',
      'commands',
      () => ({
        register: (commandId: string, handler: (...args: unknown[]) => void | Promise<void>): Disposable => {
          const remove = hostDispatch.setCommand(commandId, handler);
          transport.notify('commands.register', { commandId });
          return {
            dispose: () => {
              if (remove()) transport.notify('commands.unregister', { commandId });
            },
          };
        },
        execute: (commandId: string, ...args: unknown[]) =>
          transport.call<void>('commands.execute', { commandId, args }),
        registerWithHotkey: (
          commandId: string,
          title: string,
          handler: (...args: unknown[]) => void | Promise<void>,
          defaultBinding: string,
          options?: { global?: boolean },
        ): Disposable => {
          const remove = hostDispatch.setCommand(commandId, handler);
          transport.notify('commands.registerWithHotkey', {
            commandId,
            title,
            defaultBinding,
            ...(options !== undefined ? { options } : {}),
          });
          return {
            dispose: () => {
              if (remove()) transport.notify('commands.unregister', { commandId });
            },
          };
        },
        getBinding: (commandId: string): string | null =>
          readModel.get().commandBindings?.[commandId] ?? null,
        clearBinding: (commandId: string): void => {
          transport.notify('commands.clearBinding', { commandId });
        },
      }),
    ),

    events: gated<EventsAPI>(
      true,
      scopeLabel,
      'events',
      'events',
      () => ({
        on: (event: string, handler: (...args: unknown[]) => void): Disposable => {
          const { first, remove } = hostDispatch.addEventHandler(event, handler);
          if (first) transport.notify('events.on', { event });
          let disposed = false;
          return {
            dispose: () => {
              if (disposed) return;
              disposed = true;
              if (remove()) transport.notify('events.off', { event });
            },
          };
        },
      }),
    ),

    settings: {
      get: <T = unknown>(key: string, guard?: (value: unknown) => value is T): T | undefined => {
        const val = readModel.get().settings[key];
        if (val === undefined) return undefined;
        if (guard !== undefined && !guard(val)) {
          throw new Error(`[plugin:${boundCtx.pluginId}] settings.get("${key}"): stored value failed type validation`);
        }
        return val as T | undefined;
      },
      getAll: (): Record<string, unknown> => ({ ...readModel.get().settings }),
      set: (key: string, value: unknown): void => {
        readModel.setSettingLocal(key, value);
        transport.notify('settings.set', { key, value });
      },
      onChange: (callback: (key: string, value: unknown) => void): Disposable =>
        readModel.onSettingsChange(callback),
    } as SettingsAPI,

    agents: gated<AgentsAPI>(
      true,
      scopeLabel,
      'agents',
      'agents',
      () => ({
        list: (): AgentInfo[] => [...(readModel.get().agents ?? [])],
        createDurable: (options: unknown) => transport.call<string>('agents.createDurable', { options }),
        runQuick: (prompt: string, options?: unknown) =>
          transport.call<string>('agents.runQuick', { prompt, options }),
        kill: (agentId: string) => transport.call<void>('agents.kill', { agentId }),
        resume: (agentId: string, options?: unknown) =>
          transport.call<void>('agents.resume', { agentId, options }),
        listCompleted: (projectId?: string): CompletedQuickAgentInfo[] => {
          // As in-process: defaults to this plugin's project, and an app plugin with no project gets none.
          const pid = projectId || boundCtx.projectId;
          if (!pid) return [];
          return (readModel.get().completedAgents ?? []).filter((a) => a.projectId === pid);
        },
        dismissCompleted: (projectId: string, agentId: string): void => {
          transport.notify('agents.dismissCompleted', { projectId, agentId });
        },
        getDetailedStatus: (agentId: string): PluginAgentDetailedStatus | null =>
          readModel.get().detailedStatuses?.[agentId] ?? null,
        getModelOptions: (projectId?: string, orchestrator?: string) =>
          transport.call('agents.getModelOptions', { projectId, orchestrator }),
        listOrchestrators: (): PluginOrchestratorInfo[] => [...(readModel.get().orchestrators ?? [])],
        checkOrchestratorAvailability: (orchestrator: string) =>
          transport.call('agents.checkOrchestratorAvailability', { orchestrator }),
        onStatusChange: (cb: (agentId: string, status: string, prevStatus: string) => void): Disposable =>
          readModel.onAgentStatusChange(cb),
        onAnyChange: (cb: () => void): Disposable =>
          readModel.onAgentsAnyChange(cb),
        listSessions: (agentId: string) => transport.call('agents.listSessions', { agentId }),
        readSessionTranscript: (agentId: string, sessionId: string, offset?: number, limit?: number) =>
          transport.call('agents.readSessionTranscript', { agentId, sessionId, offset, limit }),
        getSessionSummary: (agentId: string, sessionId: string) =>
          transport.call('agents.getSessionSummary', { agentId, sessionId }),
        spawnCompanion: () => Promise.reject(new Error(removedPluginFeatureMessage('companion agents'))),
        getCompanionStatus: () => Promise.reject(new Error(removedPluginFeatureMessage('companion agents'))),
        getCompanionWorkspace: () => Promise.reject(new Error(removedPluginFeatureMessage('companion agents'))),
      }),
    ),

    navigation: gated<NavigationAPI>(
      true,
      scopeLabel,
      'navigation',
      'navigation',
      () => ({
        focusAgent: (agentId: string): void => { transport.notify('navigation.focusAgent', { agentId }); },
        setExplorerTab: (tabId: string): void => { transport.notify('navigation.setExplorerTab', { tabId }); },
        popOutAgent: (agentId: string) => transport.call<void>('navigation.popOutAgent', { agentId }),
        toggleSidebar: (): void => { transport.notify('navigation.toggleSidebar', {}); },
        toggleAccessoryPanel: (): void => { transport.notify('navigation.toggleAccessoryPanel', {}); },
      }),
    ),

    widgets: gated<WidgetsAPI>(
      true,
      scopeLabel,
      'widgets',
      'widgets',
      () => ({
        AgentTerminal: makeSlotPlaceholder('AgentTerminal') as WidgetsAPI['AgentTerminal'],
        AgentView: makeSlotPlaceholder('AgentView') as WidgetsAPI['AgentView'],
        SleepingAgent: makeSlotPlaceholder('SleepingAgent') as WidgetsAPI['SleepingAgent'],
        AgentAvatar: IsolatedAgentAvatar,
        QuickAgentGhost: makeSlotPlaceholder('QuickAgentGhost') as WidgetsAPI['QuickAgentGhost'],
        PopoutPlaceholder: makeSlotPlaceholder('PopoutPlaceholder') as WidgetsAPI['PopoutPlaceholder'],
      }),
    ),

    terminal: gated<TerminalAPI>(
      true,
      scopeLabel,
      'terminal',
      'terminal',
      () => ({
        spawn: (sessionId: string, cwd?: string) => transport.call<void>('terminal.spawn', { sessionId, cwd }),
        write: (sessionId: string, data: string): void => { transport.notify('terminal.write', { sessionId, data }); },
        resize: (sessionId: string, cols: number, rows: number): void => {
          transport.notify('terminal.resize', { sessionId, cols, rows });
        },
        kill: (sessionId: string) => transport.call<void>('terminal.kill', { sessionId }),
        getBuffer: (sessionId: string) => transport.call<string>('terminal.getBuffer', { sessionId }),
        isBusy: (sessionId: string) => transport.call<boolean>('terminal.isBusy', { sessionId }),
        onData: (sessionId: string, _callback: (data: string) => void): Disposable => {
          transport.notify('terminal.onData', { sessionId });
          return { dispose: () => { transport.notify('terminal.onData.dispose', { sessionId }); } };
        },
        onExit: (sessionId: string, _callback: (exitCode: number) => void): Disposable => {
          transport.notify('terminal.onExit', { sessionId });
          return { dispose: () => { transport.notify('terminal.onExit.dispose', { sessionId }); } };
        },
        ShellTerminal: makeSlotPlaceholder('ShellTerminal') as TerminalAPI['ShellTerminal'],
      }),
    ),

    logging: gated<LoggingAPI>(
      true,
      scopeLabel,
      'logging',
      'logging',
      () => ({
        debug: (message: string, meta?: Record<string, unknown>): void => {
          transport.notify('logging.debug', { message, meta });
        },
        info: (message: string, meta?: Record<string, unknown>): void => {
          transport.notify('logging.info', { message, meta });
        },
        warn: (message: string, meta?: Record<string, unknown>): void => {
          transport.notify('logging.warn', { message, meta });
        },
        error: (message: string, meta?: Record<string, unknown>): void => {
          transport.notify('logging.error', { message, meta });
        },
        fatal: (message: string, meta?: Record<string, unknown>): void => {
          transport.notify('logging.fatal', { message, meta });
        },
      }),
    ),

    files: gated<FilesAPI>(
      projectAvailable && !!boundCtx.projectPath,
      scopeLabel,
      'files',
      'files',
      () => makeFilesSurface(),
    ),

    process: gated<ProcessAPI>(
      (projectAvailable && !!boundCtx.projectPath) || hasIsolatedPermission(manifest, 'process'),
      scopeLabel,
      'process',
      'process',
      () => ({
        exec: (command: string, args: string[], options?: unknown) =>
          transport.call('process.exec', { command, args, options }),
      }),
    ),

    badges: gated<BadgesAPI>(
      true,
      scopeLabel,
      'badges',
      'badges',
      () => ({
        set: (badge: unknown): void => { transport.notify('badges.set', { badge }); },
        clear: (): void => { transport.notify('badges.clear', {}); },
        clearAll: (): void => { transport.notify('badges.clearAll', {}); },
      }),
    ),

    agentConfig: gated<AgentConfigAPI>(
      (projectAvailable && !!boundCtx.projectPath) || hasIsolatedPermission(manifest, 'agent-config.cross-project'),
      scopeLabel,
      'agentConfig',
      'agent-config',
      () => ({
        injectSkill: (name: string, content: string, scope?: unknown) =>
          transport.call<void>('agentConfig.injectSkill', { name, content, scope }),
        removeSkill: (name: string, scope?: unknown) =>
          transport.call<void>('agentConfig.removeSkill', { name, scope }),
        listInjectedSkills: (scope?: unknown) =>
          transport.call<string[]>('agentConfig.listInjectedSkills', { scope }),
        injectAgentTemplate: (name: string, content: string, scope?: unknown) =>
          transport.call<void>('agentConfig.injectAgentTemplate', { name, content, scope }),
        removeAgentTemplate: (name: string, scope?: unknown) =>
          transport.call<void>('agentConfig.removeAgentTemplate', { name, scope }),
        listInjectedAgentTemplates: (scope?: unknown) =>
          transport.call<string[]>('agentConfig.listInjectedAgentTemplates', { scope }),
        appendInstructions: (content: string, scope?: unknown) =>
          transport.call<void>('agentConfig.appendInstructions', { content, scope }),
        removeInstructionAppend: (scope?: unknown) =>
          transport.call<void>('agentConfig.removeInstructionAppend', { scope }),
        getInstructionAppend: (scope?: unknown) =>
          transport.call<string | null>('agentConfig.getInstructionAppend', { scope }),
        addPermissionAllowRules: (rules: string[], scope?: unknown) => {
          assertSubPermission('agent-config.permissions', 'agentConfig.addPermissionAllowRules');
          return transport.call<void>('agentConfig.addPermissionAllowRules', { rules, scope });
        },
        addPermissionDenyRules: (rules: string[], scope?: unknown) => {
          assertSubPermission('agent-config.permissions', 'agentConfig.addPermissionDenyRules');
          return transport.call<void>('agentConfig.addPermissionDenyRules', { rules, scope });
        },
        removePermissionRules: (scope?: unknown) => {
          assertSubPermission('agent-config.permissions', 'agentConfig.removePermissionRules');
          return transport.call<void>('agentConfig.removePermissionRules', { scope });
        },
        getPermissionRules: (scope?: unknown) => {
          assertSubPermission('agent-config.permissions', 'agentConfig.getPermissionRules');
          return transport.call('agentConfig.getPermissionRules', { scope });
        },
        injectMcpServers: (servers: unknown, scope?: unknown) => {
          assertSubPermission('agent-config.mcp', 'agentConfig.injectMcpServers');
          return transport.call<void>('agentConfig.injectMcpServers', { servers, scope });
        },
        removeMcpServers: (scope?: unknown) => {
          assertSubPermission('agent-config.mcp', 'agentConfig.removeMcpServers');
          return transport.call<void>('agentConfig.removeMcpServers', { scope });
        },
        getInjectedMcpServers: (scope?: unknown) => {
          assertSubPermission('agent-config.mcp', 'agentConfig.getInjectedMcpServers');
          return transport.call<Record<string, unknown>>('agentConfig.getInjectedMcpServers', { scope });
        },
        registerAgentTemplate: (): Disposable => ({ dispose: () => {} }),
        contributeWrapperPreset: (preset: unknown) =>
          transport.call<void>('agentConfig.contributeWrapperPreset', { preset }),
        removeWrapperPreset: (scope?: unknown) =>
          transport.call<void>('agentConfig.removeWrapperPreset', { scope }),
      }),
    ),

    sounds: gated<SoundsAPI>(
      true,
      scopeLabel,
      'sounds',
      'sounds',
      () => ({
        registerPack: () => transport.call<void>('sounds.registerPack', {}),
        unregisterPack: () => transport.call<void>('sounds.unregisterPack', {}),
        listPacks: () => transport.call('sounds.listPacks', {}),
      }),
    ),

    theme: gated<ThemeAPI>(
      true,
      scopeLabel,
      'theme',
      'theme',
      () => ({
        getCurrent: (): ThemeInfo => readModel.get().theme ?? {
          id: 'default',
          name: 'Default',
          type: 'dark',
          colors: {},
          hljs: {},
          terminal: {},
        },
        onDidChange: (callback: (theme: ThemeInfo) => void): Disposable =>
          readModel.onThemeChange(callback),
        getColor: (token: string): string | null =>
          readModel.get().theme?.colors?.[token] ?? null,
      }),
    ),

    workspace: gated<WorkspaceAPI>(
      true,
      scopeLabel,
      'workspace',
      'workspace',
      () => ({
        get root(): string {
          return readModel.get().workspaceRoot;
        },
        readFile: (relativePath: string) => transport.call<string>('workspace.readFile', { relativePath }),
        writeFile: (relativePath: string, content: string) =>
          transport.call<void>('workspace.writeFile', { relativePath, content }),
        mkdir: (relativePath: string) => transport.call<void>('workspace.mkdir', { relativePath }),
        delete: (relativePath: string) => transport.call<void>('workspace.delete', { relativePath }),
        stat: (relativePath: string) => transport.call('workspace.stat', { relativePath }),
        exists: (relativePath: string) => transport.call<boolean>('workspace.exists', { relativePath }),
        listDir: (relativePath?: string) => transport.call('workspace.listDir', { relativePath }),
        readTree: (relativePath?: string, options?: unknown) =>
          transport.call('workspace.readTree', { relativePath, options }),
        watch: (glob: string, callback: (events: FileEvent[]) => void): Disposable => {
          assertSubPermission('workspace.watch', 'workspace.watch');
          return startBrokerWatch('workspace.watch', { glob }, callback);
        },
        forPlugin: (targetPluginId: string) => makeWorkspaceForPlugin(targetPluginId),
        forProject: (targetProjectId: string) => makeWorkspaceForProject(targetProjectId),
      }),
    ),

    canvas: gated<CanvasAPI>(
      true,
      scopeLabel,
      'canvas',
      'canvas',
      () => ({
        registerWidgetType: (descriptor: unknown): Disposable => {
          const id = (descriptor as { id?: string } | null)?.id ?? '';
          transport.notify('canvas.registerWidgetType', { id });
          return { dispose: () => { transport.notify('canvas.unregisterWidgetType', { id }); } };
        },
        queryWidgets: (filter?: CanvasWidgetFilter): CanvasWidgetHandle[] => {
          const widgets = readModel.get().canvasWidgets ?? [];
          if (!filter) return [...widgets];
          return widgets.filter((w) => {
            if (filter.id && w.id !== filter.id) return false;
            if (filter.type && w.type !== filter.type) return false;
            if (
              filter.displayName
              && !w.displayName.toLowerCase().includes(filter.displayName.toLowerCase())
            ) {
              return false;
            }
            if (filter.metadata) {
              for (const [k, v] of Object.entries(filter.metadata)) {
                if (w.metadata?.[k] !== v) return false;
              }
            }
            return true;
          });
        },
      }),
    ),

    window: {
      setTitle: (title: string): void => { transport.notify('window.setTitle', { title }); },
      resetTitle: (): void => { transport.notify('window.resetTitle', {}); },
      getTitle: (): string => readModel.get().title || (manifest?.name ?? boundCtx.pluginId),
      usePopoutState: (): PopoutState => {
        const popouts = [...readModel.get().popouts];
        return {
          popouts,
          findAgentPopout: (agentId: string) =>
            popouts.find((p) => p.params.type === 'agent' && p.params.agentId === agentId),
          findCanvasPopout: (canvasId: string) =>
            popouts.find((p) => p.params.type === 'canvas' && p.params.canvasId === canvasId),
        };
      },
    },

    annex: gated<AnnexAPI>(
      true,
      scopeLabel,
      'annex',
      'annex',
      () => makeAnnexAPI(),
    ),

    mcp: removedMcp,

    context: contextInfo,
  };

  // Mirror `createPluginAPI`: legacy `hub` empty namespace on API 0.7 and 0.8 only (#2757).
  if ((manifest?.engine?.api ?? 0.9) < 0.9) {
    Object.defineProperty(api, 'hub', { value: Object.freeze({}), enumerable: true });
  }

  return api;
}
