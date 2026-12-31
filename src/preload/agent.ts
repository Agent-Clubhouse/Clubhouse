import type { AgentRuntimeSwitchResult, RuntimeMode } from '../shared/agent-runtime-switch';
import type { ContextWindowOptions } from '../shared/context-window';
import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { request } from './request';
import { subscription } from './subscription';
import { durableConfigInvokeFailure, type DurableConfigUpdateResult } from '../shared/durable-config-result';
import type { AgentDeleteMode, AgentDeleteResult, AgentHookEvent, AgentSleepInfo, DurableConfigUpdates, DurableCreationEvent, DurableWorktreeOptions, DeleteResult, HelperCascadeResult, HelperDeleteChoice, HelperDisposeChecks, HelperDisposeDecision, HelperDisposeRequest, HelperDisposeResult, HelperInProject, HelperStartDecisionResult, HelperStartRequest, SessionListEntry, SpawnAgentParams } from '../shared/types';
import type { HelperAccessResolution, OrchestrationOffChoice, OrchestrationPolicyPatch, ResolvedOrchestrationPolicy, SetOrchestrationPolicyResult, TurnOffOrchestrationResult } from '../shared/orchestration-policy';
import type { AccessLevel } from '../shared/agent-access';
import type { AgentGrantsView, GrantChange, GrantToolMap } from '../shared/agent-grant-changes';
import type { GrantRequest, GrantRequestAnswer } from '../shared/grant-requests';
import type { FinishedQuickAgentOp, FinishedQuickAgents, FinishedQuickAgentsChange } from '../shared/finished-quick-agents';
import type { SessionSummary, SessionTranscriptPage } from '../shared/session-types';
import type { PendingPermissionInfo, PermissionSettledInfo, PermissionResolveOutcome } from '../shared/permission-types';

export const agent = {
  agent: {
  switchRuntime: request<[projectId: string, agentId: string, mode: RuntimeMode], AgentRuntimeSwitchResult>(IPC.AGENT.SWITCH_RUNTIME, 3),
  /** Clubhouse permissions (#2971). */
  getGrantTools: request<[], GrantToolMap>(IPC.AGENT.GET_GRANT_TOOLS, 0),
  getGrants: request<[projectPath: string, agentId: string], AgentGrantsView>(IPC.AGENT.GET_GRANTS, 2),
  setGrant: request<[projectPath: string, agentId: string, change: Omit<GrantChange, 'by' | 'at'>], AgentGrantsView>(IPC.AGENT.SET_GRANT, 3),
  resetGrants: request<[projectPath: string, agentId: string], AgentGrantsView>(IPC.AGENT.RESET_GRANTS, 2),
  undoGrantChange: request<[projectPath: string, agentId: string, historyEntryId: string], AgentGrantsView>(IPC.AGENT.UNDO_GRANT_CHANGE, 3),
  /** A Clubhouse permission request waiting on the user (#2970). Sent to the main window only. */
  onGrantRequest: subscription<[request: GrantRequest]>(IPC.AGENT.GRANT_REQUEST),
  /** Permission requests that were answered, expired or dropped (#2970). */
  onGrantRequestsClosed: subscription<[requestIds: string[]]>(IPC.AGENT.GRANT_REQUESTS_CLOSED),
  /** Every permission request waiting on the user, oldest first. */
  listGrantRequests: request<[], GrantRequest[]>(IPC.AGENT.LIST_GRANT_REQUESTS, 0),
  /** Allow or decline a permission request. Main tells the agent. */
  answerGrantRequest: (requestId: string, allow: boolean, updateMode?: import('../shared/app-update').AppUpdateMode, reviewedDigest?: string): Promise<GrantRequestAnswer> =>
    ipcRenderer.invoke(IPC.AGENT.ANSWER_GRANT_REQUEST, requestId, allow, updateMode, ...(reviewedDigest === undefined ? [] : [reviewedDigest])),
  /**
   * A project's agents. With `briefDisposed`, disposed helpers, which can be
   * nearly all of a project's records, come as {@link briefDisposedAgent} rows.
   */
  listDurable: (projectPath: string, options?: { briefDisposed?: boolean }) =>
    ipcRenderer.invoke(IPC.AGENT.LIST_DURABLE, projectPath, options?.briefDisposed),
  getRunningStatuses: request<[agentIds: string[]], string[]>(IPC.AGENT.GET_RUNNING_STATUSES, 1),
  createDurable: (projectPath: string, name: string, color: string, model?: string, useWorktree?: boolean, orchestrator?: string, access?: boolean | AccessLevel, mcpIds?: string[], mcpConfigs?: Record<string, Record<string, string>>, worktreeOptions?: DurableWorktreeOptions, creationOptions?: { creationRequestId?: string }) =>
    ipcRenderer.invoke(IPC.AGENT.CREATE_DURABLE, projectPath, name, color, model, useWorktree, orchestrator, access, mcpIds, mcpConfigs, worktreeOptions, creationOptions),
  onDurableCreationEvent: subscription<[event: DurableCreationEvent]>(IPC.AGENT.DURABLE_CREATION_EVENT),
  deleteDurable: request<[projectPath: string, agentId: string]>(IPC.AGENT.DELETE_DURABLE, 2),
  renameDurable: request<[projectPath: string, agentId: string, newName: string]>(IPC.AGENT.RENAME_DURABLE, 3),
  updateDurable: request<[projectPath: string, agentId: string, updates: { name?: string; color?: string; icon?: string | null; emoji?: string | null }]>(
    IPC.AGENT.UPDATE_DURABLE, 3),
  pickIcon: request<[]>(IPC.AGENT.PICK_ICON, 0),
  saveIcon: request<[projectPath: string, agentId: string, dataUrl: string]>(IPC.AGENT.SAVE_ICON, 3),
  readIcon: request<[filename: string]>(IPC.AGENT.READ_ICON, 1),
  removeIcon: request<[projectPath: string, agentId: string]>(IPC.AGENT.REMOVE_ICON, 2),
  reorderDurable: request<[projectPath: string, orderedIds: string[]]>(IPC.AGENT.REORDER_DURABLE, 2),
  getWorktreeStatus: request<[projectPath: string, agentId: string]>(IPC.AGENT.GET_WORKTREE_STATUS, 2),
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
  listHelpers: request<[projectPath: string, agentId: string, recursive?: boolean, includeDisposed?: boolean], HelperInProject[]>(
    IPC.AGENT.LIST_HELPERS, 4),
  /** Dispose or keep an orchestrator's helpers before it is deleted (#2224). */
  resolveHelpersForDelete: request<[projectPath: string, agentId: string, choice: HelperDeleteChoice, dryRun?: boolean], HelperCascadeResult>(
    IPC.AGENT.RESOLVE_HELPERS_FOR_DELETE, 4),
  /** A helper dispose the user has to decide (#2229): the orchestrator's control level is "ask-everything". */
  onHelperDisposeRequest: subscription<[request: HelperDisposeRequest]>(IPC.AGENT.HELPER_DISPOSE_REQUEST),
  /** A dispose request answered elsewhere, e.g. from a paired phone (#159). */
  onHelperDisposeRequestClosed: subscription<[helperId: string]>(IPC.AGENT.HELPER_DISPOSE_REQUEST_CLOSED),
  /** What disposing a helper would lose: dirty files, unpushed and unmerged commits (#2232). */
  getDisposeChecks: request<[projectPath: string, agentId: string], HelperDisposeChecks>(IPC.AGENT.GET_DISPOSE_CHECKS, 2),
  /**
   * Dispose one helper (#2232). Main checks, stops it if running, checks again
   * and disposes. `force` overrides work at risk only. `seen` is what the user
   * confirmed: more at risk after the stop returns `changed` and disposes nothing.
   */
  disposeHelper: request<[projectPath: string, agentId: string, force?: boolean, seen?: HelperDisposeChecks, erase?: boolean], HelperDisposeResult>(
    IPC.AGENT.DISPOSE_HELPER, 5),
  /**
   * Tell a helper's orchestrator what the user decided about its dispose
   * request. Main refuses unless that request is pending, and answers it once.
   */
  reportDisposeDecision: request<
    [projectPath: string, helperId: string, decision: HelperDisposeDecision],
    { ok: boolean; delivered: boolean; message: string }
  >(IPC.AGENT.REPORT_DISPOSE_DECISION, 3),
  /**
   * A project's agent configs changed: a parent link, a creation, a disposal
   * or a handoff. Called with the project path, at most every 150ms per project.
   */
  onConfigsChanged: subscription<[projectPath: string]>(IPC.AGENT.CONFIGS_CHANGED),
  /** A paired computer set or removed an agent's icon. A set keeps the file name, so the image has to be read again. */
  onIconChanged: subscription<[agentId: string]>(IPC.AGENT.ICON_CHANGED),
  /** A helper start waiting on the user's approval (#2234). Sent to the main window only. */
  onHelperStartRequest: subscription<[request: HelperStartRequest]>(IPC.AGENT.HELPER_START_REQUEST),
  /** Start requests that were answered, expired or dropped (#2234). */
  onHelperStartRequestsClosed: subscription<[requestIds: string[]]>(IPC.AGENT.HELPER_START_REQUESTS_CLOSED),
  /** Every helper start waiting on the user, oldest first. */
  listHelperStartRequests: request<[], HelperStartRequest[]>(IPC.AGENT.LIST_HELPER_START_REQUESTS, 0),
  /** Approve a waiting helper start. Main runs every start check but the control level, once. */
  approveHelperStart: request<[projectPath: string, requestId: string], HelperStartDecisionResult>(IPC.AGENT.APPROVE_HELPER_START, 2),
  /** Decline a waiting helper start. Main tells the orchestrator. */
  declineHelperStart: request<[projectPath: string, requestId: string], HelperStartDecisionResult>(IPC.AGENT.DECLINE_HELPER_START, 2),
  /** Remove a disposed helper's row for good. Refuses an agent that isn't disposed. */
  removeDisposed: request<[projectPath: string, agentId: string], DeleteResult>(IPC.AGENT.REMOVE_DISPOSED, 2),
  /** An agent's resolved orchestration policy (#2228), or null for an unknown agent. */
  getOrchestrationPolicy: request<[projectPath: string, agentId: string], ResolvedOrchestrationPolicy | null>(
    IPC.AGENT.GET_ORCHESTRATION_POLICY, 2),
  /** Change policy fields (null resets one). Turning off with helpers returns needsHelperChoice and changes nothing. */
  setOrchestrationPolicy: request<[projectPath: string, agentId: string, patch: OrchestrationPolicyPatch], SetOrchestrationPolicyResult>(
    IPC.AGENT.SET_ORCHESTRATION_POLICY, 3),
  /** Turn orchestration off, keeping or disposing the helpers; cancel changes nothing. */
  turnOffOrchestration: request<[projectPath: string, agentId: string, choice: OrchestrationOffChoice, force?: boolean], TurnOffOrchestrationResult>(
    IPC.AGENT.TURN_OFF_ORCHESTRATION, 4),
  /** The launch access this orchestrator's helpers would get now, ranked for `helperProvider` (default: its own). */
  resolveHelperAccess: request<[projectPath: string, agentId: string, helperProvider?: string], HelperAccessResolution>(
    IPC.AGENT.RESOLVE_HELPER_ACCESS, 3),
  readQuickSummary: request<[agentId: string, projectPath?: string]>(IPC.AGENT.READ_QUICK_SUMMARY, 2),
  /** The stored finished quick agents; the first window ever hands over `legacy`, its localStorage copy (#2467). */
  hydrateFinishedQuick: request<[legacy: FinishedQuickAgents], FinishedQuickAgents>(IPC.AGENT.FINISHED_QUICK_HYDRATE, 1),
  /** Apply one op in main. `seq` counts up per window; broadcasts acknowledge it. */
  applyFinishedQuickOp: request<[clientId: string, seq: number, op: FinishedQuickAgentOp], void>(IPC.AGENT.FINISHED_QUICK_APPLY, 3),
  onFinishedQuickChanged: subscription<[change: FinishedQuickAgentsChange]>(IPC.AGENT.FINISHED_QUICK_CHANGED),
  getDurableConfig: (projectPath: string, agentId: string, forLaunch?: boolean) =>
    ipcRenderer.invoke(IPC.AGENT.GET_DURABLE_CONFIG, projectPath, agentId, ...(forLaunch === undefined ? [] : [forLaunch])),
  updateDurableConfig: request<[projectPath: string, agentId: string, updates: DurableConfigUpdates]>(IPC.AGENT.UPDATE_DURABLE_CONFIG, 3),
  /** The same save, resolving with a typed result for every outcome, failures included (#5335). */
  updateDurableConfigResult: (projectPath: string, agentId: string, updates: DurableConfigUpdates): Promise<DurableConfigUpdateResult> =>
    ipcRenderer.invoke(IPC.AGENT.UPDATE_DURABLE_CONFIG, projectPath, agentId, updates, true).then(
      (result: DurableConfigUpdateResult) => result,
      // Only the sender guard and the argument checks reject a typed save.
      (error: unknown) => durableConfigInvokeFailure(error),
    ),

  // New orchestrator-based methods
  spawnAgent: request<[params: Omit<SpawnAgentParams, 'agentFile' | 'agentSource'>]>(IPC.AGENT.SPAWN_AGENT, 1),

  /**
   * `waitForExit`: resolve once the PTY exited and its session id is saved (restart-with-resume).
   * `quickAutoExit`: the exit a terminal quick agent is sent after its turn finished, not a person's stop (#4447).
   */
  killAgent: request<[agentId: string, projectPath: string, waitForExit?: boolean, quickAutoExit?: boolean]>(IPC.AGENT.KILL_AGENT, 4),

  getModelOptions: request<[projectPath: string, orchestrator?: string]>(IPC.AGENT.GET_MODEL_OPTIONS, 2),
  getContextWindowOptions: request<[projectPath: string, orchestrator?: string, model?: string], ContextWindowOptions>(
    IPC.AGENT.GET_CONTEXT_WINDOW_OPTIONS, 3),

  checkOrchestrator: request<[projectPath?: string, orchestrator?: string]>(IPC.AGENT.CHECK_ORCHESTRATOR, 2),

  getOrchestrators: request<[]>(IPC.AGENT.GET_ORCHESTRATORS, 0),

  getSummaryInstruction: request<[agentId: string, projectPath: string, orchestrator?: string]>(IPC.AGENT.GET_SUMMARY_INSTRUCTION, 3),

  readTranscript: request<[agentId: string], string | null>(IPC.AGENT.READ_TRANSCRIPT, 1),

  getTranscriptInfo: request<[agentId: string], { totalEvents: number; fileSizeBytes: number } | null>(IPC.AGENT.GET_TRANSCRIPT_INFO, 1),

  readTranscriptPage: request<[agentId: string, offset: number, limit: number], { events: unknown[]; totalEvents: number } | null>(
    IPC.AGENT.READ_TRANSCRIPT_PAGE, 3),

  /** Transcript events from a byte cursor: complete lines only, malformed lines skipped (run monitor). */
  readTranscriptFrom: request<
    [agentId: string, cursor: number],
    { events: unknown[]; cursor: number; skipped: number; more: boolean; reset: boolean } | null
  >(IPC.AGENT.READ_TRANSCRIPT_FROM, 2),

  onHookEvent: (callback: (agentId: string, event: AgentHookEvent) => void) => {
    // Hook events may arrive as a single event or as a batched array
    // (the broadcast policy merges events within a 50ms window).
    return subscription<[agentId: string, events: AgentHookEvent | AgentHookEvent[]]>(IPC.AGENT.HOOK_EVENT)((agentId, events) => {
      for (const event of [events].flat()) callback(agentId, event);
    });
  },

  onAgentWaking: subscription<[agentId: string]>(IPC.AGENT.AGENT_WAKING),

  onAgentAwoke: subscription<[agentId: string]>(IPC.AGENT.AGENT_AWOKE),

  onAgentWakeFailed: subscription<[agentId: string, errorMessage: string]>(IPC.AGENT.AGENT_WAKE_FAILED),

  onAgentMaterializationFailed: subscription<[agentId: string, errorMessage: string]>(IPC.AGENT.AGENT_MATERIALIZATION_FAILED),

  onAgentSleepReason: subscription<[agentId: string, info: AgentSleepInfo]>(IPC.AGENT.AGENT_SLEEP_REASON),

  onAgentSleeping: subscription<[agentId: string]>(IPC.AGENT.AGENT_SLEEPING),

  listSessions: request<[projectPath: string, agentId: string, orchestrator?: string], SessionListEntry[]>(IPC.AGENT.LIST_SESSIONS, 3),

  updateSessionName: request<[projectPath: string, agentId: string, sessionId: string, friendlyName: string | null]>(
    IPC.AGENT.UPDATE_SESSION_NAME, 4),

  readSessionTranscript: (projectPath: string, agentId: string, sessionId: string, offset: number, limit: number, orchestrator?: string): Promise<SessionTranscriptPage | null> =>
    ipcRenderer.invoke(IPC.AGENT.READ_SESSION_TRANSCRIPT, projectPath, agentId, sessionId, offset, limit, orchestrator),

  getSessionSummary: request<[projectPath: string, agentId: string, sessionId: string, orchestrator?: string], SessionSummary | null>(
    IPC.AGENT.GET_SESSION_SUMMARY, 4),

  // Durable (PTY) agent permission queue — desktop-local approve/deny.
  listPendingPermissions: request<[agentId?: string], PendingPermissionInfo[]>(IPC.AGENT.LIST_PENDING_PERMISSIONS, 1),

  resolvePendingPermission: request<[agentId: string, requestId: string, decision: 'allow' | 'deny'], PermissionResolveOutcome>(
    IPC.AGENT.RESOLVE_PENDING_PERMISSION, 3),

  onPermissionPending: subscription<[agentId: string, permission: PendingPermissionInfo]>(IPC.AGENT.PERMISSION_PENDING),

  onPermissionSettled: subscription<[agentId: string, settled: PermissionSettledInfo]>(IPC.AGENT.PERMISSION_SETTLED),

  // Backup & recovery
  getBackupInfo: request<[projectPath: string]>(IPC.AGENT.GET_BACKUP_INFO, 1),
  restoreFromBackup: request<[projectPath: string]>(IPC.AGENT.RESTORE_FROM_BACKUP, 1),


  previewDeletePatchExport: request<[projectPath: string, agentId: string], import('../shared/legacy-patch-export').LegacyPatchExportPreview>(
    IPC.AGENT.PREVIEW_DELETE_PATCH_EXPORT, 2),

  },
};
