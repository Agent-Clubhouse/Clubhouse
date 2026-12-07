/**
 * Shared types and constants for the isolated community plugin runtime host
 * and in-frame SDK (#4939 step 4).
 *
 * Renderer-safe (no Electron or Node imports).
 */
import type {
  AgentInfo,
  CanvasWidgetHandle,
  CompletedQuickAgentInfo,
  PluginAgentDetailedStatus,
  PluginContextInfo,
  PluginManifest,
  PluginOrchestratorInfo,
  PluginPermission,
  PluginRenderMode,
  PopoutEntry,
  ProjectInfo,
  ThemeInfo,
} from './plugin-types';

/**
 * Resource budgets for the main-side isolated plugin runtime watchdog,
 * modelled on `HTML_PREVIEW_LIMITS` (`src/shared/html-preview.ts`).
 */
export const PLUGIN_ISOLATION_WATCHDOG_LIMITS = {
  /** Per-plugin OOPIF working-set memory budget (KiB): 256 MiB. */
  memoryKiB: 256 * 1024,
  /** Combined working-set memory budget across all isolated plugins (KiB): 1 GiB. */
  totalMemoryKiB: 1024 * 1024,
  /** Cumulative CPU seconds permitted within `cpuWindowMs`. */
  cpuSeconds: 10,
  /** Sliding CPU window length (ms). */
  cpuWindowMs: 60_000,
  /** Unresponsive liveness probe threshold (ms). */
  hangMs: 5_000,
  /** Watchdog polling cadence (ms). */
  sampleMs: 500,
} as const;

export type PluginIsolationWatchdogLimits = {
  readonly memoryKiB: number;
  readonly totalMemoryKiB: number;
  readonly cpuSeconds: number;
  readonly cpuWindowMs: number;
  readonly hangMs: number;
  readonly sampleMs: number;
};

export type PluginIsolationRetireReason =
  | 'process_isolation_lost'
  | 'metrics_unavailable'
  | 'memory_budget_exceeded'
  | 'total_memory_budget_exceeded'
  | 'cpu_budget_exceeded'
  | 'hang_timeout'
  | 'render_process_gone';

export const PLUGIN_ISOLATION_RETIRE_MESSAGES: Readonly<Record<PluginIsolationRetireReason, string>> = {
  process_isolation_lost: 'Isolated plugin could not maintain a separate renderer process.',
  metrics_unavailable: 'Isolated plugin resource limits are unavailable on this host.',
  memory_budget_exceeded: 'Isolated plugin exceeded its memory budget.',
  total_memory_budget_exceeded: 'Isolated plugins exceeded their combined memory budget.',
  cpu_budget_exceeded: 'Isolated plugin exceeded its CPU budget.',
  hang_timeout: 'Isolated plugin stopped responding and was retired.',
  render_process_gone: 'Isolated plugin process terminated unexpectedly.',
};

/** Host renderer -> main request to prepare an isolated plugin runtime activation. */
export interface IsolatedPluginActivateRequest {
  readonly pluginId: string;
  readonly projectId?: string;
  readonly projectPath?: string;
  readonly version?: number;
}

/** Main -> host renderer response describing the prepared isolated plugin runtime. */
export interface IsolatedPluginActivateResponse {
  readonly activationId: string;
  readonly opaqueHost: string;
  readonly origin: string;
  readonly runtimeUrl: string;
  readonly entryUrl: string;
  readonly dataDir: string;
  readonly workspaceRoot: string;
}

/** Host renderer -> main request to tear down an isolated plugin activation. */
export interface IsolatedPluginDeactivateRequest {
  readonly activationId: string;
  readonly pluginId?: string;
}

/** Main -> host renderer notification when the watchdog retires an isolated plugin. */
export interface IsolatedPluginRetiredEvent {
  readonly activationId: string;
  readonly pluginId: string;
  readonly reason: PluginIsolationRetireReason;
  readonly message: string;
}

/** Permission-scoped read-model snapshot pushed from host to isolated runtime frame. */
export interface IsolatedPluginReadModelSnapshot {
  readonly settings: Record<string, unknown>;
  readonly title: string;
  readonly popouts: readonly PopoutEntry[];
  readonly dataDir: string;
  readonly workspaceRoot: string;
  readonly projects?: readonly ProjectInfo[];
  readonly activeProject?: ProjectInfo | null;
  readonly agents?: readonly AgentInfo[];
  readonly completedAgents?: readonly CompletedQuickAgentInfo[];
  readonly detailedStatuses?: Readonly<Record<string, PluginAgentDetailedStatus | null>>;
  readonly orchestrators?: readonly PluginOrchestratorInfo[];
  readonly commandBindings?: Readonly<Record<string, string | null>>;
  readonly theme?: ThemeInfo | null;
  readonly canvasWidgets?: readonly CanvasWidgetHandle[];
  readonly externalRoots?: Readonly<Record<string, string>>;
  readonly sharedWorkspaceRoots?: Readonly<Record<string, string>>;
  readonly projectWorkspaces?: Readonly<Record<string, { readonly projectId: string; readonly projectPath: string }>>;
}

/** Serializable context snapshot delivered to the isolated runtime frame. */
export interface IsolatedPluginContextPayload {
  readonly pluginId: string;
  readonly pluginPath: string;
  readonly scope: PluginManifest['scope'];
  readonly projectId?: string;
  readonly projectPath?: string;
  readonly settings: Record<string, unknown>;
}

/** Frame -> host: runtime frame loaded bootstrap.js and is ready to receive the one-shot port. */
export interface IsolatedFrameReadyMessage {
  readonly type: 'clubhouse-isolated:frame-ready';
}

/** Host -> frame (transferred with `[MessagePort]` once, locked to exact origin). */
export interface IsolatedFrameBootstrapMessage {
  readonly type: 'clubhouse-isolated:bootstrap';
  readonly activationId: string;
  readonly entryUrl: string;
  readonly manifest: PluginManifest;
  readonly context: IsolatedPluginContextPayload;
  readonly mode: PluginRenderMode;
  readonly snapshot: IsolatedPluginReadModelSnapshot;
}

/** Frame -> host: plugin module imported and `activate()` resolved. */
export interface IsolatedFrameActivateOkMessage {
  readonly type: 'clubhouse-isolated:activate-ok';
  readonly activationId: string;
}

/** Frame -> host: bootstrap, module import, or `activate()` failed. */
export interface IsolatedFrameActivateErrorMessage {
  readonly type: 'clubhouse-isolated:activate-error';
  readonly activationId: string;
  readonly phase: 'bootstrap' | 'module' | 'activate';
  readonly message: string;
  readonly stack?: string;
}

/** Frame -> host: plugin attempted to call an API method without declaring its permission. */
export interface IsolatedFramePermissionViolationMessage {
  readonly type: 'clubhouse-isolated:permission-violation';
  readonly activationId: string;
  readonly pluginId: string;
  readonly permission: PluginPermission;
  readonly apiName: string;
}

/** Host -> frame: dispose subscriptions and run `deactivate()`. */
export interface IsolatedFrameDeactivateMessage {
  readonly type: 'clubhouse-isolated:deactivate';
  readonly activationId: string;
}

/** Frame -> host: deactivation finished. */
export interface IsolatedFrameDeactivateDoneMessage {
  readonly type: 'clubhouse-isolated:deactivate-done';
  readonly activationId: string;
}

/** Host -> frame: updated permission-scoped read-model snapshot. */
export interface IsolatedFrameSnapshotUpdateMessage {
  readonly type: 'clubhouse-isolated:snapshot-update';
  readonly activationId: string;
  readonly snapshot: Partial<IsolatedPluginReadModelSnapshot>;
}

/** Host -> frame: run a command handler the plugin registered in-frame (#4939 step 6). */
export interface IsolatedFrameCommandInvokeMessage {
  readonly type: 'clubhouse-isolated:command-invoke';
  readonly activationId: string;
  readonly invocationId: string;
  readonly commandId: string;
  readonly args: readonly unknown[];
}

/** Frame -> host: result of an `IsolatedFrameCommandInvokeMessage`. */
export interface IsolatedFrameCommandResultMessage {
  readonly type: 'clubhouse-isolated:command-result';
  readonly activationId: string;
  readonly invocationId: string;
  readonly ok: boolean;
  readonly message?: string;
}

/** Host -> frame: a host plugin event the plugin subscribed to with `events.on` (#4939 step 6). */
export interface IsolatedFrameHostEventMessage {
  readonly type: 'clubhouse-isolated:event';
  readonly activationId: string;
  readonly event: string;
  readonly args: readonly unknown[];
}

/** Host -> frame: the host theme's CSS custom properties, applied to the frame's root (#4939 step 6). */
export interface IsolatedFrameThemeVarsMessage {
  readonly type: 'clubhouse-isolated:theme-vars';
  readonly activationId: string;
  readonly vars: Readonly<Record<string, string>>;
}

export type IsolatedFrameToHostMessage =
  | IsolatedFrameReadyMessage
  | IsolatedFrameActivateOkMessage
  | IsolatedFrameActivateErrorMessage
  | IsolatedFramePermissionViolationMessage
  | IsolatedFrameDeactivateDoneMessage
  | IsolatedFrameCommandResultMessage;

export type IsolatedHostToFrameMessage =
  | IsolatedFrameBootstrapMessage
  | IsolatedFrameDeactivateMessage
  | IsolatedFrameSnapshotUpdateMessage
  | IsolatedFrameCommandInvokeMessage
  | IsolatedFrameHostEventMessage
  | IsolatedFrameThemeVarsMessage;

export type IsolatedPluginContextInfo = PluginContextInfo;
