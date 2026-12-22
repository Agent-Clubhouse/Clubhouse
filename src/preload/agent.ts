import type { AgentRuntimeSwitchResult, RuntimeMode } from '../shared/agent-runtime-switch';
import type { ContextWindowOptions } from '../shared/context-window';
import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { durableConfigInvokeFailure, type DurableConfigUpdateResult } from '../shared/durable-config-result';
import type { AgentDeleteMode, AgentDeleteResult, AgentHookEvent, AgentSleepInfo, DurableConfigUpdates, DurableCreationEvent, DurableWorktreeOptions, DeleteResult, HelperCascadeResult, HelperDeleteChoice, HelperDisposeChecks, HelperDisposeDecision, HelperDisposeRequest, HelperDisposeResult, HelperInProject, HelperStartDecisionResult, HelperStartRequest, RemoveDisposedManyResult } from '../shared/types';
import type { HelperAccessResolution, OrchestrationOffChoice, OrchestrationPolicyPatch, ResolvedOrchestrationPolicy, SetOrchestrationPolicyResult, TurnOffOrchestrationResult } from '../shared/orchestration-policy';
import type { AccessLevel } from '../shared/agent-access';
import type { AgentGrantsView, GrantChange, GrantToolMap } from '../shared/agent-grant-changes';
import type { GrantRequest, GrantRequestAnswer } from '../shared/grant-requests';
import type { FinishedQuickAgentOp, FinishedQuickAgents, FinishedQuickAgentsChange } from '../shared/finished-quick-agents';
import type { DeletePatchArtifactRef } from '../shared/delete-patch-command';
import type { DeletePatchArtifactChunk, LocalDeletePatchEntry, LocalDeletePatchSaveResult } from '../shared/delete-patch-recovery';
import type { PendingPermissionInfo, PermissionSettledInfo, PermissionResolveOutcome } from '../shared/permission-types';

export const agent = {
  agent: {
  switchRuntime: (projectId: string, agentId: string, mode: RuntimeMode): Promise<AgentRuntimeSwitchResult> =>
    ipcRenderer.invoke(IPC.AGENT.SWITCH_RUNTIME, projectId, agentId, mode),
  /** Clubhouse permissions (#2971). */
  getGrantTools: (): Promise<GrantToolMap> =>
    ipcRenderer.invoke(IPC.AGENT.GET_GRANT_TOOLS),
  getGrants: (projectPath: string, agentId: string): Promise<AgentGrantsView> =>
    ipcRenderer.invoke(IPC.AGENT.GET_GRANTS, projectPath, agentId),
  setGrant: (projectPath: string, agentId: string, change: Omit<GrantChange, 'by' | 'at'>): Promise<AgentGrantsView> =>
    ipcRenderer.invoke(IPC.AGENT.SET_GRANT, projectPath, agentId, change),
  resetGrants: (projectPath: string, agentId: string): Promise<AgentGrantsView> =>
    ipcRenderer.invoke(IPC.AGENT.RESET_GRANTS, projectPath, agentId),
  undoGrantChange: (projectPath: string, agentId: string, historyEntryId: string): Promise<AgentGrantsView> =>
    ipcRenderer.invoke(IPC.AGENT.UNDO_GRANT_CHANGE, projectPath, agentId, historyEntryId),
  /** A Clubhouse permission request waiting on the user (#2970). Sent to the main window only. */
  onGrantRequest: (callback: (request: GrantRequest) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, request: GrantRequest) => callback(request);
    ipcRenderer.on(IPC.AGENT.GRANT_REQUEST, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.GRANT_REQUEST, listener); };
  },
  /** Permission requests that were answered, expired or dropped (#2970). */
  onGrantRequestsClosed: (callback: (requestIds: string[]) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, requestIds: string[]) => callback(requestIds);
    ipcRenderer.on(IPC.AGENT.GRANT_REQUESTS_CLOSED, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.GRANT_REQUESTS_CLOSED, listener); };
  },
  /** Every permission request waiting on the user, oldest first. */
  listGrantRequests: (): Promise<GrantRequest[]> =>
    ipcRenderer.invoke(IPC.AGENT.LIST_GRANT_REQUESTS),
  /** Allow or decline a permission request. Main tells the agent. */
  answerGrantRequest: (requestId: string, allow: boolean, updateMode?: import('../shared/app-update').AppUpdateMode, reviewedDigest?: string): Promise<GrantRequestAnswer> =>
    ipcRenderer.invoke(IPC.AGENT.ANSWER_GRANT_REQUEST, requestId, allow, updateMode, ...(reviewedDigest === undefined ? [] : [reviewedDigest])),
  /**
   * A project's agents. With `briefDisposed`, disposed helpers, which can be
   * nearly all of a project's records, come as {@link briefDisposedAgent} rows.
   */
  listDurable: (projectPath: string, options?: { briefDisposed?: boolean }) =>
    ipcRenderer.invoke(IPC.AGENT.LIST_DURABLE, projectPath, options?.briefDisposed),
  getRunningStatuses: (agentIds: string[]): Promise<string[]> =>
    ipcRenderer.invoke(IPC.AGENT.GET_RUNNING_STATUSES, agentIds),
  /** `creationOptions.copyLegacyDefaults`: copy the project's legacy agent defaults into it, as asked on the New agent page (#3245). */
  createDurable: (projectPath: string, name: string, color: string, model?: string, useWorktree?: boolean, orchestrator?: string, access?: boolean | AccessLevel, mcpIds?: string[], mcpConfigs?: Record<string, Record<string, string>>, worktreeOptions?: DurableWorktreeOptions, creationOptions?: { copyLegacyDefaults?: boolean; creationRequestId?: string }) =>
    ipcRenderer.invoke(IPC.AGENT.CREATE_DURABLE, projectPath, name, color, model, useWorktree, orchestrator, access, mcpIds, mcpConfigs, worktreeOptions, creationOptions),
  onDurableCreationEvent: (callback: (event: DurableCreationEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, creationEvent: DurableCreationEvent) => callback(creationEvent);
    ipcRenderer.on(IPC.AGENT.DURABLE_CREATION_EVENT, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.DURABLE_CREATION_EVENT, listener); };
  },
  deleteDurable: (projectPath: string, agentId: string) =>
    ipcRenderer.invoke(IPC.AGENT.DELETE_DURABLE, projectPath, agentId),
  renameDurable: (projectPath: string, agentId: string, newName: string) =>
    ipcRenderer.invoke(IPC.AGENT.RENAME_DURABLE, projectPath, agentId, newName),
  updateDurable: (projectPath: string, agentId: string, updates: { name?: string; color?: string; icon?: string | null; emoji?: string | null }) =>
    ipcRenderer.invoke(IPC.AGENT.UPDATE_DURABLE, projectPath, agentId, updates),
  pickIcon: () =>
    ipcRenderer.invoke(IPC.AGENT.PICK_ICON),
  saveIcon: (projectPath: string, agentId: string, dataUrl: string) =>
    ipcRenderer.invoke(IPC.AGENT.SAVE_ICON, projectPath, agentId, dataUrl),
  readIcon: (filename: string) =>
    ipcRenderer.invoke(IPC.AGENT.READ_ICON, filename),
  removeIcon: (projectPath: string, agentId: string) =>
    ipcRenderer.invoke(IPC.AGENT.REMOVE_ICON, projectPath, agentId),
  reorderDurable: (projectPath: string, orderedIds: string[]) =>
    ipcRenderer.invoke(IPC.AGENT.REORDER_DURABLE, projectPath, orderedIds),
  getWorktreeStatus: (projectPath: string, agentId: string) =>
    ipcRenderer.invoke(IPC.AGENT.GET_WORKTREE_STATUS, projectPath, agentId),
  /**
   * Delete a durable agent (#3182). An orchestrator's helpers are disposed or
   * kept first, by `helperChoice`; one left over stops the delete. save-patch
   * asks where to save before anything changes.
   */
  deleteAgent: (projectPath: string, agentId: string, mode: AgentDeleteMode, helperChoice?: HelperDeleteChoice, previewReference?: string): Promise<AgentDeleteResult> =>
    ipcRenderer.invoke(IPC.AGENT.DELETE_AGENT, projectPath, agentId, mode, helperChoice, ...(previewReference === undefined ? [] : [previewReference])),
  /**
   * Live helpers of a durable agent, or every one below it with `recursive`
   * (#2224), in every project, each with its own project (#2514). Disposed
   * direct helpers too with `includeDisposed`.
   */
  listHelpers: (projectPath: string, agentId: string, recursive?: boolean, includeDisposed?: boolean): Promise<HelperInProject[]> =>
    ipcRenderer.invoke(IPC.AGENT.LIST_HELPERS, projectPath, agentId, recursive, includeDisposed),
  /** Dispose or keep an orchestrator's helpers before it is deleted (#2224). */
  resolveHelpersForDelete: (projectPath: string, agentId: string, choice: HelperDeleteChoice, dryRun?: boolean): Promise<HelperCascadeResult> =>
    ipcRenderer.invoke(IPC.AGENT.RESOLVE_HELPERS_FOR_DELETE, projectPath, agentId, choice, dryRun),
  /** A helper dispose the user has to decide (#2229): the orchestrator's control level is "ask-everything". */
  onHelperDisposeRequest: (callback: (request: HelperDisposeRequest) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, request: HelperDisposeRequest) => callback(request);
    ipcRenderer.on(IPC.AGENT.HELPER_DISPOSE_REQUEST, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.HELPER_DISPOSE_REQUEST, listener); };
  },
  /** A dispose request answered elsewhere, e.g. from a paired phone (#159). */
  onHelperDisposeRequestClosed: (callback: (helperId: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, helperId: string) => callback(helperId);
    ipcRenderer.on(IPC.AGENT.HELPER_DISPOSE_REQUEST_CLOSED, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.HELPER_DISPOSE_REQUEST_CLOSED, listener); };
  },
  /** What disposing a helper would lose: dirty files, unpushed and unmerged commits (#2232). */
  getDisposeChecks: (projectPath: string, agentId: string): Promise<HelperDisposeChecks> =>
    ipcRenderer.invoke(IPC.AGENT.GET_DISPOSE_CHECKS, projectPath, agentId),
  /**
   * Dispose one helper (#2232). Main checks, stops it if running, checks again
   * and disposes. `force` overrides work at risk only. `seen` is what the user
   * confirmed: more at risk after the stop returns `changed` and disposes nothing.
   */
  disposeHelper: (projectPath: string, agentId: string, force?: boolean, seen?: HelperDisposeChecks): Promise<HelperDisposeResult> =>
    ipcRenderer.invoke(IPC.AGENT.DISPOSE_HELPER, projectPath, agentId, force, seen),
  /**
   * Tell a helper's orchestrator what the user decided about its dispose
   * request. Main refuses unless that request is pending, and answers it once.
   */
  reportDisposeDecision: (projectPath: string, helperId: string, decision: HelperDisposeDecision): Promise<{ ok: boolean; delivered: boolean; message: string }> =>
    ipcRenderer.invoke(IPC.AGENT.REPORT_DISPOSE_DECISION, projectPath, helperId, decision),
  /**
   * A project's agent configs changed: a parent link, a creation, a disposal
   * or a handoff. Called with the project path, at most every 150ms per project.
   */
  onConfigsChanged: (callback: (projectPath: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, projectPath: string) => callback(projectPath);
    ipcRenderer.on(IPC.AGENT.CONFIGS_CHANGED, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.CONFIGS_CHANGED, listener); };
  },
  /** A paired computer set or removed an agent's icon. A set keeps the file name, so the image has to be read again. */
  onIconChanged: (callback: (agentId: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, agentId: string) => callback(agentId);
    ipcRenderer.on(IPC.AGENT.ICON_CHANGED, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.ICON_CHANGED, listener); };
  },
  /** A helper start waiting on the user's approval (#2234). Sent to the main window only. */
  onHelperStartRequest: (callback: (request: HelperStartRequest) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, request: HelperStartRequest) => callback(request);
    ipcRenderer.on(IPC.AGENT.HELPER_START_REQUEST, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.HELPER_START_REQUEST, listener); };
  },
  /** Start requests that were answered, expired or dropped (#2234). */
  onHelperStartRequestsClosed: (callback: (requestIds: string[]) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, requestIds: string[]) => callback(requestIds);
    ipcRenderer.on(IPC.AGENT.HELPER_START_REQUESTS_CLOSED, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.HELPER_START_REQUESTS_CLOSED, listener); };
  },
  /** Every helper start waiting on the user, oldest first. */
  listHelperStartRequests: (): Promise<HelperStartRequest[]> =>
    ipcRenderer.invoke(IPC.AGENT.LIST_HELPER_START_REQUESTS),
  /** Approve a waiting helper start. Main runs every start check but the control level, once. */
  approveHelperStart: (projectPath: string, requestId: string): Promise<HelperStartDecisionResult> =>
    ipcRenderer.invoke(IPC.AGENT.APPROVE_HELPER_START, projectPath, requestId),
  /** Decline a waiting helper start. Main tells the orchestrator. */
  declineHelperStart: (projectPath: string, requestId: string): Promise<HelperStartDecisionResult> =>
    ipcRenderer.invoke(IPC.AGENT.DECLINE_HELPER_START, projectPath, requestId),
  /** Remove a disposed helper's row for good. Refuses an agent that isn't disposed. */
  removeDisposed: (projectPath: string, agentId: string): Promise<DeleteResult> =>
    ipcRenderer.invoke(IPC.AGENT.REMOVE_DISPOSED, projectPath, agentId),
  /** Remove many disposed helpers' rows, for Settings' Clear all (#3186). Each is checked like removeDisposed. */
  removeDisposedMany: (entries: Array<{ projectPath: string; agentId: string }>): Promise<RemoveDisposedManyResult> =>
    ipcRenderer.invoke(IPC.AGENT.REMOVE_DISPOSED_MANY, entries),
  /** An agent's resolved orchestration policy (#2228), or null for an unknown agent. */
  getOrchestrationPolicy: (projectPath: string, agentId: string): Promise<ResolvedOrchestrationPolicy | null> =>
    ipcRenderer.invoke(IPC.AGENT.GET_ORCHESTRATION_POLICY, projectPath, agentId),
  /** Change policy fields (null resets one). Turning off with helpers returns needsHelperChoice and changes nothing. */
  setOrchestrationPolicy: (projectPath: string, agentId: string, patch: OrchestrationPolicyPatch): Promise<SetOrchestrationPolicyResult> =>
    ipcRenderer.invoke(IPC.AGENT.SET_ORCHESTRATION_POLICY, projectPath, agentId, patch),
  /** Turn orchestration off, keeping or disposing the helpers; cancel changes nothing. */
  turnOffOrchestration: (projectPath: string, agentId: string, choice: OrchestrationOffChoice, force?: boolean): Promise<TurnOffOrchestrationResult> =>
    ipcRenderer.invoke(IPC.AGENT.TURN_OFF_ORCHESTRATION, projectPath, agentId, choice, force),
  /** The launch access this orchestrator's helpers would get now, ranked for `helperProvider` (default: its own). */
  resolveHelperAccess: (projectPath: string, agentId: string, helperProvider?: string): Promise<HelperAccessResolution> =>
    ipcRenderer.invoke(IPC.AGENT.RESOLVE_HELPER_ACCESS, projectPath, agentId, helperProvider),
  readQuickSummary: (agentId: string, projectPath?: string) =>
    ipcRenderer.invoke(IPC.AGENT.READ_QUICK_SUMMARY, agentId, projectPath),
  /** The stored finished quick agents; the first window ever hands over `legacy`, its localStorage copy (#2467). */
  hydrateFinishedQuick: (legacy: FinishedQuickAgents): Promise<FinishedQuickAgents> =>
    ipcRenderer.invoke(IPC.AGENT.FINISHED_QUICK_HYDRATE, legacy),
  /** Apply one op in main. `seq` counts up per window; broadcasts acknowledge it. */
  applyFinishedQuickOp: (clientId: string, seq: number, op: FinishedQuickAgentOp): Promise<void> =>
    ipcRenderer.invoke(IPC.AGENT.FINISHED_QUICK_APPLY, clientId, seq, op),
  onFinishedQuickChanged: (callback: (change: FinishedQuickAgentsChange) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, change: FinishedQuickAgentsChange) => callback(change);
    ipcRenderer.on(IPC.AGENT.FINISHED_QUICK_CHANGED, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.FINISHED_QUICK_CHANGED, listener); };
  },
  getDurableConfig: (projectPath: string, agentId: string, forLaunch?: boolean) =>
    ipcRenderer.invoke(IPC.AGENT.GET_DURABLE_CONFIG, projectPath, agentId, ...(forLaunch === undefined ? [] : [forLaunch])),
  updateDurableConfig: (projectPath: string, agentId: string, updates: DurableConfigUpdates) =>
    ipcRenderer.invoke(IPC.AGENT.UPDATE_DURABLE_CONFIG, projectPath, agentId, updates),
  /** The same save, resolving with a typed result for every outcome, failures included (#5335). */
  updateDurableConfigResult: (projectPath: string, agentId: string, updates: DurableConfigUpdates): Promise<DurableConfigUpdateResult> =>
    ipcRenderer.invoke(IPC.AGENT.UPDATE_DURABLE_CONFIG, projectPath, agentId, updates, true).then(
      (result: DurableConfigUpdateResult) => result,
      // Only the sender guard and the argument checks reject a typed save.
      (error: unknown) => durableConfigInvokeFailure(error),
    ),

  // New orchestrator-based methods
  spawnAgent: (params: {
    agentId: string;
    name?: string;
    parentAgentId?: string;
    projectPath: string;
    cwd: string;
    kind: 'durable' | 'quick';
    model?: string;
    mission?: string;
    systemPrompt?: string;
    allowedTools?: string[];
    orchestrator?: string;
    freeAgentMode?: boolean;
    /** Access (#2761); wins over freeAgentMode. */
    access?: AccessLevel;
    resume?: boolean;
    sessionId?: string;
    permissionMode?: 'auto' | 'skip-all';
    /** Clubhouse-managed quick agents: start from this template. */
    managedTemplate?: { id: string; agentName: string };
  }) => ipcRenderer.invoke(IPC.AGENT.SPAWN_AGENT, params),

  /**
   * `waitForExit`: resolve once the PTY exited and its session id is saved (restart-with-resume).
   * `quickAutoExit`: the exit a terminal quick agent is sent after its turn finished, not a person's stop (#4447).
   */
  killAgent: (agentId: string, projectPath: string, waitForExit?: boolean, quickAutoExit?: boolean) =>
    ipcRenderer.invoke(IPC.AGENT.KILL_AGENT, agentId, projectPath, waitForExit, quickAutoExit),

  getModelOptions: (projectPath: string, orchestrator?: string) =>
    ipcRenderer.invoke(IPC.AGENT.GET_MODEL_OPTIONS, projectPath, orchestrator),
  getContextWindowOptions: (projectPath: string, orchestrator?: string, model?: string): Promise<ContextWindowOptions> =>
    ipcRenderer.invoke(IPC.AGENT.GET_CONTEXT_WINDOW_OPTIONS, projectPath, orchestrator, model),

  checkOrchestrator: (projectPath?: string, orchestrator?: string) =>
    ipcRenderer.invoke(IPC.AGENT.CHECK_ORCHESTRATOR, projectPath, orchestrator),

  getOrchestrators: () =>
    ipcRenderer.invoke(IPC.AGENT.GET_ORCHESTRATORS),

  getSummaryInstruction: (agentId: string, projectPath: string, orchestrator?: string) =>
    ipcRenderer.invoke(IPC.AGENT.GET_SUMMARY_INSTRUCTION, agentId, projectPath, orchestrator),

  readTranscript: (agentId: string): Promise<string | null> =>
    ipcRenderer.invoke(IPC.AGENT.READ_TRANSCRIPT, agentId),

  getTranscriptInfo: (agentId: string): Promise<{ totalEvents: number; fileSizeBytes: number } | null> =>
    ipcRenderer.invoke(IPC.AGENT.GET_TRANSCRIPT_INFO, agentId),

  readTranscriptPage: (agentId: string, offset: number, limit: number): Promise<{ events: unknown[]; totalEvents: number } | null> =>
    ipcRenderer.invoke(IPC.AGENT.READ_TRANSCRIPT_PAGE, agentId, offset, limit),

  /** Transcript events from a byte cursor: complete lines only, malformed lines skipped (run monitor). */
  readTranscriptFrom: (agentId: string, cursor: number): Promise<{ events: unknown[]; cursor: number; skipped: number; more: boolean; reset: boolean } | null> =>
    ipcRenderer.invoke(IPC.AGENT.READ_TRANSCRIPT_FROM, agentId, cursor),

  onHookEvent: (callback: (agentId: string, event: {
    kind: string;
    toolName?: string;
    toolInput?: Record<string, unknown>;
    message?: string;
    toolVerb?: string;
    toolUseId?: string;
    timestamp: number;
  }) => void) => {
    // Hook events may arrive as a single event or as a batched array
    // (the broadcast policy merges events within a 50ms window).
    const listener = (_event: Electron.IpcRendererEvent, agentId: string, hookEventOrBatch: AgentHookEvent | AgentHookEvent[]) => {
      if (Array.isArray(hookEventOrBatch)) {
        for (const ev of hookEventOrBatch) {
          callback(agentId, ev);
        }
      } else {
        callback(agentId, hookEventOrBatch);
      }
    };
    ipcRenderer.on(IPC.AGENT.HOOK_EVENT, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.HOOK_EVENT, listener); };
  },

  onAgentWaking: (callback: (agentId: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, agentId: string) =>
      callback(agentId);
    ipcRenderer.on(IPC.AGENT.AGENT_WAKING, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.AGENT_WAKING, listener); };
  },

  onAgentAwoke: (callback: (agentId: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, agentId: string) =>
      callback(agentId);
    ipcRenderer.on(IPC.AGENT.AGENT_AWOKE, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.AGENT_AWOKE, listener); };
  },

  onAgentWakeFailed: (callback: (agentId: string, errorMessage: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, agentId: string, errorMessage: string) =>
      callback(agentId, errorMessage);
    ipcRenderer.on(IPC.AGENT.AGENT_WAKE_FAILED, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.AGENT_WAKE_FAILED, listener); };
  },

  onAgentMaterializationFailed: (callback: (agentId: string, errorMessage: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, agentId: string, errorMessage: string) =>
      callback(agentId, errorMessage);
    ipcRenderer.on(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, listener); };
  },

  onAgentSleepReason: (callback: (agentId: string, info: AgentSleepInfo) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, agentId: string, info: AgentSleepInfo) =>
      callback(agentId, info);
    ipcRenderer.on(IPC.AGENT.AGENT_SLEEP_REASON, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.AGENT_SLEEP_REASON, listener); };
  },

  onAgentSleeping: (callback: (agentId: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, agentId: string) =>
      callback(agentId);
    ipcRenderer.on(IPC.AGENT.AGENT_SLEEPING, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.AGENT_SLEEPING, listener); };
  },

  listSessions: (projectPath: string, agentId: string, orchestrator?: string): Promise<Array<{
    sessionId: string;
    startedAt: string;
    lastActiveAt: string;
    friendlyName?: string;
    /** It kept failing every turn (#3240): choosing it starts a new session. */
    blocked?: boolean;
  }>> =>
    ipcRenderer.invoke(IPC.AGENT.LIST_SESSIONS, projectPath, agentId, orchestrator),

  updateSessionName: (projectPath: string, agentId: string, sessionId: string, friendlyName: string | null) =>
    ipcRenderer.invoke(IPC.AGENT.UPDATE_SESSION_NAME, projectPath, agentId, sessionId, friendlyName),

  readSessionTranscript: (projectPath: string, agentId: string, sessionId: string, offset: number, limit: number, orchestrator?: string): Promise<{
    events: Array<{
      id: string;
      timestamp: number;
      type: string;
      toolName?: string;
      toolInput?: Record<string, unknown>;
      text?: string;
      filePath?: string;
      usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; conflict?: boolean };
      messageId?: string;
      usageMissing?: boolean;
      costUsd?: number;
      durationMs?: number;
      model?: string;
    }>;
    totalEvents: number;
  } | null> =>
    ipcRenderer.invoke(IPC.AGENT.READ_SESSION_TRANSCRIPT, projectPath, agentId, sessionId, offset, limit, orchestrator),

  getSessionSummary: (projectPath: string, agentId: string, sessionId: string, orchestrator?: string): Promise<{
    summary: string | null;
    filesModified: string[];
    totalToolCalls: number;
    toolsUsed: string[];
    totalCostUsd: number;
    totalDurationMs: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCacheReadTokens?: number;
    totalCacheWriteTokens?: number;
    tokenUsage?: 'complete' | 'partial' | 'none';
    tokenUsageConflicts?: number;
    model: string | null;
    orchestrator: string | null;
    eventCount: number;
    startedAt: string | null;
    lastActiveAt: string | null;
  } | null> =>
    ipcRenderer.invoke(IPC.AGENT.GET_SESSION_SUMMARY, projectPath, agentId, sessionId, orchestrator),

  // Durable (PTY) agent permission queue — desktop-local approve/deny.
  listPendingPermissions: (agentId?: string): Promise<PendingPermissionInfo[]> =>
    ipcRenderer.invoke(IPC.AGENT.LIST_PENDING_PERMISSIONS, agentId),

  resolvePendingPermission: (
    agentId: string,
    requestId: string,
    decision: 'allow' | 'deny',
  ): Promise<PermissionResolveOutcome> =>
    ipcRenderer.invoke(IPC.AGENT.RESOLVE_PENDING_PERMISSION, agentId, requestId, decision),

  onPermissionPending: (callback: (agentId: string, permission: PendingPermissionInfo) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, agentId: string, permission: PendingPermissionInfo) =>
      callback(agentId, permission);
    ipcRenderer.on(IPC.AGENT.PERMISSION_PENDING, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.PERMISSION_PENDING, listener); };
  },

  onPermissionSettled: (callback: (agentId: string, settled: PermissionSettledInfo) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, agentId: string, settled: PermissionSettledInfo) =>
      callback(agentId, settled);
    ipcRenderer.on(IPC.AGENT.PERMISSION_SETTLED, listener);
    return () => { ipcRenderer.removeListener(IPC.AGENT.PERMISSION_SETTLED, listener); };
  },

  // Backup & recovery
  getBackupInfo: (projectPath: string) =>
    ipcRenderer.invoke(IPC.AGENT.GET_BACKUP_INFO, projectPath),
  restoreFromBackup: (projectPath: string) =>
    ipcRenderer.invoke(IPC.AGENT.RESTORE_FROM_BACKUP, projectPath),

  listRecoveredPatches: (): Promise<LocalDeletePatchEntry[]> => ipcRenderer.invoke(IPC.AGENT.LIST_RECOVERED_PATCHES),
  readRecoveredPatch: (id: string, offset: number, length: number): Promise<DeletePatchArtifactChunk> => ipcRenderer.invoke(IPC.AGENT.READ_RECOVERED_PATCH, id, offset, length),
  saveRecoveredPatch: (reference: DeletePatchArtifactRef): Promise<LocalDeletePatchSaveResult> => ipcRenderer.invoke(IPC.AGENT.SAVE_RECOVERED_PATCH, reference),

  previewDeletePatchExport: (projectPath: string, agentId: string): Promise<import('../shared/legacy-patch-export').LegacyPatchExportPreview> => ipcRenderer.invoke(IPC.AGENT.PREVIEW_DELETE_PATCH_EXPORT, projectPath, agentId),

  },
};
