import type { HumanGroupRolesView } from '../shared/human-group-roles';
import type {
  GroupProjectCreateHost,
  GroupProjectCreateOptions,
  GroupProjectMembershipOptions,
  GroupProjectMembershipView,
  RemoteCreateOutcome,
} from '../shared/group-project-types';
import type { RemoteFileWatchIntent, RemoteFileWatchUpdate } from '../shared/remote-file-watch';
import type { CheckpointTarget, CheckpointView, CheckpointChange, CheckpointAdmission, CheckpointReceipt } from '../shared/remote-checkpoint-operation';
import type { AgentSessionResumeResult } from '../shared/agent-session-resume';
import type { HandoffPolicyChange, HandoffPolicyIntent, HandoffPolicyOutcome, HandoffPolicyView } from '../shared/remote-handoff-policy';
import type { UpdateRecovery, UpdateRecoveryAction } from '../shared/annex-update-recovery';
import type { AgentRuntimeInfo, AgentRuntimeSwitchResult, RuntimeMode } from '../shared/agent-runtime-switch';
import type { RemoteMarketplaceCatalog, RemoteMarketplaceIntent, RemoteMarketplaceOperation } from '../shared/annex-marketplace';
import type { RemoteNotificationSnapshot } from '../shared/remote-notification-settings';
import type { ManagedLibraryPage, ManagedLibraryQuery } from '../shared/remote-managed-library';
import type { AgentAppDefaultsSnapshot } from '../shared/remote-agent-app-defaults';
import type { OtherAppPreferences } from '../shared/remote-other-app-preferences';
import type { RemoteAppSettings, RemoteAppSettingsPatch } from '../shared/remote-app-settings';
import type { SelectedDispatcherDetails, SelectedDispatcherPageQuery } from '../shared/selected-dispatcher-details';
import type { RemoteDetailsQuery } from '../shared/remote-details-query';
import { ipcRenderer } from 'electron';
import type { RemoteAgentSettings } from '../shared/remote-agent-settings';
import type { RemoteAgentDetails } from '../shared/remote-agent-details';
import type { RemoteAgentChanges, RemoteChangesQuery } from '../shared/remote-agent-changes';
import { IPC } from '../shared/ipc-channels';
import type { ControllerChatQuery, ControllerChatPage, ControllerChatSessions, ControllerReadResult } from '../shared/controller-chat';
import type { PermissionResolveOutcome } from '../shared/permission-types';
import type { SoundPackImportAdmission, SoundPackImportCapabilities, SoundPackImportCatalog, SoundPackImportInput, SoundPackImportCommit, SoundPackImportReceipt } from '../shared/remote-sound-pack-import';
import type { RemoteActionIntent, RemoteActionReceipt, RemoteActionsCatalog, RemoteActionHistory, RemoteActionAdmission } from '../shared/remote-actions';
import type { RemoteHelperSettings, HelperSettingsAdmission, HelperSettingsIntent, HelperSettingsReceipt } from '../shared/remote-helper-settings';
import type { PairingRecoveryRequest, PairingRecoveryResult } from '../shared/annex-pairing-recovery';

import type { HostAvailability, HostAvailabilityChange, HostAvailabilityResult, HostAvailabilityTarget } from '../shared/host-availability';
import type { RemoteFileRequest, RemoteFileResults } from '../shared/annex-files';
import type { RelationshipAction, RelationshipAdmission, RelationshipOutcome, RelationshipSelection, RelationshipView } from '../shared/remote-relationships';
import type { AgentHelperTemplateTarget, AgentHelperTemplateView, AgentHelperTemplateChange, AgentHelperTemplateAdmission, AgentHelperTemplateReceipt } from '../shared/remote-agent-helper-template';
import type { AgentIconTarget, AgentIconView, AgentIconChange, AgentIconAdmission, AgentIconReceipt } from '../shared/remote-agent-icon';
import type { FolderSettingTarget, FolderSettingsView, FolderSettingChange, FolderSettingAdmission, FolderSettingReceipt } from '../shared/remote-folder-setting';

import type { LocalTerminalDropIntent, TerminalDropManifest, LocalTerminalDropOperation, TerminalDropReceipt } from '../shared/terminal-file-drop';
import type { AnnexSettings, DeleteResult, DurableAgentConfig, HelperCascadeResult, HelperDeleteChoice, HelperDisposeChecks, HelperInProject, RemoteAnnexNetworkMembersResult, RemoveDisposedManyResult } from '../shared/types';
import type { HelperAccessResolution, OrchestrationOffChoice, TurnOffOrchestrationResult } from '../shared/orchestration-policy';
import type { AgentGrantsView, GrantChange, GrantToolMap } from '../shared/agent-grant-changes';
import type {
  RemoteDefaultAccessRequest,
  RemoteDefaultAccessResponse,
  RemoteDeleteSoundPackResponse,
  RemoteExperimentalSettingsResponse,
  RemoteHeadlessSettingsPatch,
  RemoteHeadlessSettingsResponse,
  RemoteLoggingNamespacesResponse,
  RemoteLoggingSettingsPatch,
  RemoteLoggingSettingsResponse,
  RemoteOrchestrationSettingsPatch,
  RemoteOrchestrationSettingsResponse,
  RemoteOrchestratorHookServerRequest,
  RemoteOrchestratorSettingsPatch,
  RemoteOrchestratorSettingsResponse,
  RemoteSessionSettingsPatch,
  RemoteSessionSettingsResponse,
  RemoteSoundPacksResponse,
  RemoteThemeResponse,
  RemoteThemeSaveRequest,
  RemoteUpdateStatusResponse,
} from '../shared/remote-app-parity';
import type { FeedbackConnectResult, FeedbackDisconnectResult, FeedbackHeldClearResult, FeedbackHeldReleaseResult, FeedbackStatus } from '../shared/feedback-types';
import type { BackfillOffer, BackfillRange, BackfillStatus, TelemetryDestinationKind } from '../shared/telemetry/settings-types';
import type {
  RemoteBackfillStartResponse,
  RemoteTelemetryActionResult,
  RemoteTelemetryEnableResult,
  RemoteTelemetryOtlpConfigInput,
  RemoteTelemetrySaveAcknowledgements,
  RemoteTelemetryStatus,
} from '../shared/remote-telemetry-parity';
import type { UsageSummary, UsageSummaryDays, UsageSummaryOptions } from '../shared/usage-summary';

export const annexClient = {
  annexClient: {
  updateRecovery: (fingerprint: string, action?: UpdateRecoveryAction): Promise<UpdateRecovery> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.UPDATE_RECOVERY, fingerprint, action),
  projectManagement: (machine: string, operation: import('../shared/remote-project-management').ProjectManagementOperation, input: Record<string, unknown>): Promise<import('../shared/remote-project-management').ProjectManagementResult> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PROJECT_MANAGEMENT, machine, operation, input),
  helperSettings: (host: string): Promise<RemoteHelperSettings> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.HUMAN_HELPER_SETTINGS, host, 'read'),
  helperSettingsAdmission: (host: string): Promise<HelperSettingsAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.HUMAN_HELPER_SETTINGS, host, 'admission'),
  helperSettingsSubmit: (host: string, intent: HelperSettingsIntent): Promise<HelperSettingsReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.HUMAN_HELPER_SETTINGS, host, 'submit', intent),
  helperSettingsOutcome: (host: string, operation: string): Promise<HelperSettingsReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.HUMAN_HELPER_SETTINGS, host, 'status', operation),
  actionsCatalog: (host: string): Promise<RemoteActionsCatalog> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.HUMAN_ACTIONS, host, 'catalog'),
  actionsAdmission: (host: string): Promise<RemoteActionAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.HUMAN_ACTIONS, host, 'admission'),
  actionsHistory: (host: string, id: string): Promise<RemoteActionHistory> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.HUMAN_ACTIONS, host, 'history', id),
  actionsSubmit: (host: string, intent: RemoteActionIntent): Promise<RemoteActionReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.HUMAN_ACTIONS, host, 'submit', intent),
  actionsOutcome: (host: string, operation: string): Promise<RemoteActionReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.HUMAN_ACTIONS, host, 'status', operation),
  marketplaceCatalog: (host: string): Promise<RemoteMarketplaceCatalog> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MARKETPLACE, host, 'catalog'),
  marketplaceSubmit: (host: string, intent: RemoteMarketplaceIntent): Promise<RemoteMarketplaceOperation> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MARKETPLACE, host, 'submit', intent),
  marketplaceStatus: (host: string, operation: string): Promise<RemoteMarketplaceOperation> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MARKETPLACE, host, 'status', operation),
  getNotificationSettings: (fingerprint: string): Promise<RemoteNotificationSnapshot> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.GET_NOTIFICATION_SETTINGS, fingerprint),
  getManagedLibrary: (host: string, query: ManagedLibraryQuery): Promise<ManagedLibraryPage> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.GET_MANAGED_LIBRARY, host, query),
  getAgentAppDefaults: (host: string): Promise<AgentAppDefaultsSnapshot> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.GET_AGENT_APP_DEFAULTS, host),
  getOtherAppPreferences: (host: string): Promise<OtherAppPreferences> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.GET_OTHER_APP_PREFERENCES, host),
  getAppSettings: (fingerprint: string): Promise<RemoteAppSettings> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.GET_APP_SETTINGS, fingerprint),
  patchAppSettings: (fingerprint: string, patch: RemoteAppSettingsPatch): Promise<RemoteAppSettings> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.PATCH_APP_SETTINGS, fingerprint, patch),
  getSatellites: () =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GET_SATELLITES),
  connect: (fingerprint: string, bearerToken?: string) =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.CONNECT, fingerprint, bearerToken),
  disconnect: (fingerprint: string) =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.DISCONNECT, fingerprint),
  retry: (fingerprint: string) =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.RETRY, fingerprint),
  scan: () =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.SCAN),
  ptyInput: (satelliteId: string, agentId: string, data: string) =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PTY_INPUT, satelliteId, agentId, data),
  /** Binary input (one byte per character, e.g. xterm `onBinary`), byte-for-byte. */
  ptyInputBinary: (satelliteId: string, agentId: string, data: string) =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PTY_INPUT_BINARY, satelliteId, agentId, data),
  ptyResize: (satelliteId: string, agentId: string, cols: number, rows: number) =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PTY_RESIZE, satelliteId, agentId, cols, rows),
  agentSpawn: (satelliteId: string, params: unknown) =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_SPAWN, satelliteId, params),
  agentKill: (satelliteId: string, agentId: string) =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_KILL, satelliteId, agentId),
  agentWake: (satelliteId: string, agentId: string, options?: { resume?: boolean; mission?: string }) =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_WAKE, satelliteId, agentId, options),
  ptyGetBuffer: (satelliteId: string, agentId: string): Promise<string> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PTY_GET_BUFFER, satelliteId, agentId),
  /** The buffer plus the seq it includes; live `pty:data` events carry the same seq. */
  ptyGetBufferSnapshot: (satelliteId: string, agentId: string): Promise<{ data: string; seq: number }> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PTY_GET_BUFFER_SNAPSHOT, satelliteId, agentId),
  ptyIsShellBusy: (satelliteId: string, sessionId: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PTY_IS_SHELL_BUSY, satelliteId, sessionId),
  fileOperation: <K extends RemoteFileRequest['op']>(satelliteId: string, projectId: string, request: RemoteFileRequest & { op: K }): Promise<RemoteFileResults[K]> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.FILE_OPERATION, satelliteId, projectId, request),
  fileTree: (satelliteId: string, projectId: string, options?: { path?: string; depth?: number; includeHidden?: boolean }): Promise<unknown[]> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.FILE_TREE, satelliteId, projectId, options),
  fileRead: (satelliteId: string, projectId: string, path: string): Promise<string> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.FILE_READ, satelliteId, projectId, path),
  ptySpawnShell: (satelliteId: string, sessionId: string, projectId: string, agentId?: string, worktreeId?: string): Promise<void> =>
    worktreeId !== undefined
      ? ipcRenderer.invoke(IPC.ANNEX_CLIENT.PTY_SPAWN_SHELL, satelliteId, sessionId, projectId, agentId, worktreeId)
      : agentId !== undefined
        ? ipcRenderer.invoke(IPC.ANNEX_CLIENT.PTY_SPAWN_SHELL, satelliteId, sessionId, projectId, agentId)
        : ipcRenderer.invoke(IPC.ANNEX_CLIENT.PTY_SPAWN_SHELL, satelliteId, sessionId, projectId),
  ptyCloseShell: (satelliteId: string, sessionId: string): Promise<void> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PTY_CLOSE_SHELL, satelliteId, sessionId),
  clipboardImage: (satelliteId: string, agentId: string, base64: string, mimeType: string): Promise<void> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.CLIPBOARD_IMAGE, satelliteId, agentId, base64, mimeType),
  /** A page of a satellite chat agent's transcript and state (#2390). */
  agentSettings: (machine: string, agentId: string): Promise<ControllerReadResult<RemoteAgentSettings>> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_SETTINGS, machine, agentId),
  dispatcherDetails: (machine: string, query?: SelectedDispatcherPageQuery, expectedAgentId?: string): Promise<ControllerReadResult<SelectedDispatcherDetails>> =>
    query === undefined ? ipcRenderer.invoke(IPC.ANNEX_CLIENT.DISPATCHER_DETAILS, machine) : ipcRenderer.invoke(IPC.ANNEX_CLIENT.DISPATCHER_DETAILS, machine, query, expectedAgentId),
  agentDetails: (machine: string, agentId: string, query?: RemoteDetailsQuery): Promise<ControllerReadResult<RemoteAgentDetails>> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_DETAILS, machine, agentId, query),
  agentChanges: (machine: string, agentId: string, query: RemoteChangesQuery): Promise<ControllerReadResult<RemoteAgentChanges>> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_CHANGES, machine, agentId, query),
  controllerChatPage: (machine: string, opts: ControllerChatQuery = {}): Promise<ControllerReadResult<ControllerChatPage>> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.CONTROLLER_CHAT_PAGE, machine, opts),
  controllerChatSessions: (machine: string): Promise<ControllerReadResult<ControllerChatSessions>> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.CONTROLLER_CHAT_SESSIONS, machine),
  /** A page of a satellite chat agent's transcript and state (#2390). */
  chatPage: (satelliteId: string, agentId: string, opts?: { beforeSeq?: number; limit?: number; fullEventSeq?: number; sessionId?: string; permissionRequestId?: string }): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.CHAT_PAGE, satelliteId, agentId, opts ?? {}),
  /** Sends a chat command (chat.send, chat.permission, …) for a satellite's agent; answers its receipt (#2390). */
  mobileRead: (satelliteId: string, resource: 'agent-settings' | 'create-options' | 'dispatcher-settings' | 'helper-routing', id?: string, options?: { refresh?: boolean }) =>
    options === undefined
      ? ipcRenderer.invoke(IPC.ANNEX_CLIENT.MOBILE_READ, satelliteId, resource, id)
      : ipcRenderer.invoke(IPC.ANNEX_CLIENT.MOBILE_READ, satelliteId, resource, id, options),
  chatAnswer: (satelliteId: string, command: Record<string, unknown>): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.CHAT_ANSWER, satelliteId, command),
  helperAnswer: (satelliteId: string, requestId: string, answer: 'approve' | 'decline', force?: boolean): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.HELPER_ANSWER, satelliteId, requestId, answer, force),
  runtimeInfo: (satelliteId: string, agentId: string): Promise<AgentRuntimeInfo> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.RUNTIME_INFO, satelliteId, agentId),
  runtimeSwitch: (satelliteId: string, agentId: string, mode: RuntimeMode, expectedRuntime?: RuntimeMode): Promise<AgentRuntimeSwitchResult> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.RUNTIME_SWITCH, satelliteId, agentId, mode, expectedRuntime),
  chatCommand: (satelliteId: string, command: Record<string, unknown>): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.CHAT_COMMAND, satelliteId, command),
  respondPermission: (satelliteId: string, agentId: string, requestId: string, decision: 'allow' | 'deny', reviewedDigest?: string): Promise<PermissionResolveOutcome> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.RESPOND_PERMISSION, satelliteId, agentId, requestId, decision, ...(reviewedDigest ? [reviewedDigest] : [])),
  operationReceipt: (satelliteId: string, id: string): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.OPERATION_RECEIPT, satelliteId, id),
  gitOperation: (satelliteId: string, projectId: string, params: { operation: string; [key: string]: unknown }): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GIT_OPERATION, satelliteId, projectId, params),
  sessionResume: (satelliteId: string, agentId: string, sessionId: string, message?: string): Promise<AgentSessionResumeResult> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.SESSION_RESUME, satelliteId, agentId, sessionId, message),
  sessionList: (satelliteId: string, agentId: string, projectId: string, orchestrator?: string): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.SESSION_LIST, satelliteId, agentId, projectId, orchestrator),
  sessionTranscript: (satelliteId: string, agentId: string, sessionId: string, projectId: string, offset: number, limit: number, orchestrator?: string): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.SESSION_TRANSCRIPT, satelliteId, agentId, sessionId, projectId, offset, limit, orchestrator),
  sessionSummary: (satelliteId: string, agentId: string, sessionId: string, projectId: string, orchestrator?: string): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.SESSION_SUMMARY, satelliteId, agentId, sessionId, projectId, orchestrator),
  agentCreateDurable: (satelliteId: string, projectId: string, params: {
    name: string; color: string; model?: string; useWorktree?: boolean;
    orchestrator?: string; freeAgentMode?: boolean; mcpIds?: string[];
  }): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_CREATE_DURABLE, satelliteId, projectId, params),
  agentDeleteDurable: (satelliteId: string, projectId: string, agentId: string, mode: string, helpers?: 'dispose' | 'keep'): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_DELETE_DURABLE, satelliteId, projectId, agentId, mode, helpers),
  agentWorktreeStatus: (satelliteId: string, projectId: string, agentId: string): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_WORKTREE_STATUS, satelliteId, projectId, agentId),
  agentListHelpers: (satelliteId: string, projectId: string, agentId: string, recursive?: boolean, includeDisposed?: boolean): Promise<HelperInProject[]> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_LIST_HELPERS, satelliteId, projectId, agentId, recursive, includeDisposed),
  agentDisposeChecks: (satelliteId: string, projectId: string, agentId: string): Promise<HelperDisposeChecks> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_DISPOSE_CHECKS, satelliteId, projectId, agentId),
  agentDeleteHelpersPreview: (satelliteId: string, projectId: string, agentId: string, choice: HelperDeleteChoice): Promise<HelperCascadeResult> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_DELETE_HELPERS_PREVIEW, satelliteId, projectId, agentId, choice),
  agentHelperAccess: (satelliteId: string, projectId: string, agentId: string, helperProvider?: string): Promise<HelperAccessResolution> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_HELPER_ACCESS, satelliteId, projectId, agentId, helperProvider),
  agentGetGrants: (satelliteId: string, projectId: string, agentId: string): Promise<AgentGrantsView> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_GET_GRANTS, satelliteId, projectId, agentId),
  agentGetGrantTools: (satelliteId: string): Promise<GrantToolMap> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_GET_GRANT_TOOLS, satelliteId),
  agentBackupInfo: (satelliteId: string, projectId: string): Promise<{ backupAgents: DurableAgentConfig[]; currentCount: number; recoveryRequired?: boolean } | null> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_BACKUP_INFO, satelliteId, projectId),
  agentRemoveDisposed: (satelliteId: string, projectId: string, agentId: string): Promise<DeleteResult> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_REMOVE_DISPOSED, satelliteId, projectId, agentId),
  agentRemoveDisposedMany: (satelliteId: string, entries: Array<{ projectId: string; agentId: string }>): Promise<RemoveDisposedManyResult> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_REMOVE_DISPOSED_MANY, satelliteId, entries),
  agentTurnOffOrchestration: (satelliteId: string, projectId: string, agentId: string, choice: OrchestrationOffChoice, force?: boolean): Promise<TurnOffOrchestrationResult> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_TURN_OFF_ORCHESTRATION, satelliteId, projectId, agentId, choice, force),
  agentUpdateSessionName: (satelliteId: string, projectId: string, agentId: string, sessionId: string, friendlyName: string | null): Promise<void> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_UPDATE_SESSION_NAME, satelliteId, projectId, agentId, sessionId, friendlyName),
  agentSetGrant: (satelliteId: string, projectId: string, agentId: string, change: Omit<GrantChange, 'by' | 'at'>): Promise<AgentGrantsView> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_SET_GRANT, satelliteId, projectId, agentId, change),
  agentResetGrants: (satelliteId: string, projectId: string, agentId: string): Promise<AgentGrantsView> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_RESET_GRANTS, satelliteId, projectId, agentId),
  agentRestoreFromBackup: (satelliteId: string, projectId: string): Promise<{ restoredCount: number; agents: DurableAgentConfig[] }> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_RESTORE_FROM_BACKUP, satelliteId, projectId),
  appGetLoggingSettings: (satelliteId: string): Promise<RemoteLoggingSettingsResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_LOGGING_SETTINGS, satelliteId),
  appSaveLoggingSettings: (satelliteId: string, patch: RemoteLoggingSettingsPatch): Promise<RemoteLoggingSettingsResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_SAVE_LOGGING_SETTINGS, satelliteId, patch),
  appGetLoggingNamespaces: (satelliteId: string): Promise<RemoteLoggingNamespacesResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_LOGGING_NAMESPACES, satelliteId),
  appGetTheme: (satelliteId: string): Promise<RemoteThemeResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_THEME, satelliteId),
  appGetOrchestratorSettings: (satelliteId: string): Promise<RemoteOrchestratorSettingsResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_ORCHESTRATOR_SETTINGS, satelliteId),
  appGetHeadlessSettings: (satelliteId: string): Promise<RemoteHeadlessSettingsResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_HEADLESS_SETTINGS, satelliteId),
  appGetOrchestrationSettings: (satelliteId: string): Promise<RemoteOrchestrationSettingsResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_ORCHESTRATION_SETTINGS, satelliteId),
  appGetSessionSettings: (satelliteId: string): Promise<RemoteSessionSettingsResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_SESSION_SETTINGS, satelliteId),
  appGetExperimentalSettings: (satelliteId: string): Promise<RemoteExperimentalSettingsResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_EXPERIMENTAL_SETTINGS, satelliteId),
  appGetUsageSummary: (satelliteId: string, days: UsageSummaryDays, options?: UsageSummaryOptions): Promise<UsageSummary> =>
    options !== undefined
      ? ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_USAGE_SUMMARY, satelliteId, days, options)
      : ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_USAGE_SUMMARY, satelliteId, days),
  appListSoundPacks: (satelliteId: string): Promise<RemoteSoundPacksResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_LIST_SOUND_PACKS, satelliteId),
  appGetUpdateStatus: (satelliteId: string): Promise<RemoteUpdateStatusResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_UPDATE_STATUS, satelliteId),
  appSaveTheme: (satelliteId: string, input: RemoteThemeSaveRequest): Promise<RemoteThemeResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_SAVE_THEME, satelliteId, input),
  appSaveOrchestratorSettings: (satelliteId: string, patch: RemoteOrchestratorSettingsPatch): Promise<RemoteOrchestratorSettingsResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_SAVE_ORCHESTRATOR_SETTINGS, satelliteId, patch),
  appSetOrchestratorHookServer: (satelliteId: string, input: RemoteOrchestratorHookServerRequest): Promise<RemoteOrchestratorSettingsResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_SET_ORCHESTRATOR_HOOK_SERVER, satelliteId, input),
  appSaveHeadlessSettings: (satelliteId: string, patch: RemoteHeadlessSettingsPatch): Promise<RemoteHeadlessSettingsResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_SAVE_HEADLESS_SETTINGS, satelliteId, patch),
  appGetDefaultAccess: (satelliteId: string): Promise<RemoteDefaultAccessResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_DEFAULT_ACCESS, satelliteId),
  appSetDefaultAccess: (satelliteId: string, input: RemoteDefaultAccessRequest): Promise<RemoteDefaultAccessResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_SET_DEFAULT_ACCESS, satelliteId, input),
  appSaveOrchestrationSettings: (satelliteId: string, patch: RemoteOrchestrationSettingsPatch): Promise<RemoteOrchestrationSettingsResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_SAVE_ORCHESTRATION_SETTINGS, satelliteId, patch),
  appSaveSessionSettings: (satelliteId: string, patch: RemoteSessionSettingsPatch): Promise<RemoteSessionSettingsResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_SAVE_SESSION_SETTINGS, satelliteId, patch),
  appDeleteSoundPack: (satelliteId: string, packId: string): Promise<RemoteDeleteSoundPackResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_DELETE_SOUND_PACK, satelliteId, packId),
  appGetFeedbackStatus: (satelliteId: string): Promise<FeedbackStatus> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_FEEDBACK_STATUS, satelliteId),
  appConnectFeedback: (satelliteId: string, invitation: string): Promise<FeedbackConnectResult> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_CONNECT_FEEDBACK, satelliteId, invitation),
  appDisconnectFeedback: (satelliteId: string): Promise<FeedbackDisconnectResult> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_DISCONNECT_FEEDBACK, satelliteId),
  appReleaseHeldFeedback: (satelliteId: string, releaseToken: string): Promise<FeedbackHeldReleaseResult> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_RELEASE_HELD_FEEDBACK, satelliteId, releaseToken),
  appClearHeldFeedback: (satelliteId: string, clearToken: string): Promise<FeedbackHeldClearResult> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_CLEAR_HELD_FEEDBACK, satelliteId, clearToken),
  appGetTelemetryStatus: (satelliteId: string): Promise<RemoteTelemetryStatus> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_STATUS, satelliteId),
  appSaveTelemetryAzure: (
    satelliteId: string,
    connectionString: string,
    ack?: RemoteTelemetrySaveAcknowledgements,
  ): Promise<RemoteTelemetryEnableResult> =>
    ack !== undefined
      ? ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_AZURE, satelliteId, connectionString, ack)
      : ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_AZURE, satelliteId, connectionString),
  appClearTelemetryAzure: (satelliteId: string): Promise<RemoteTelemetryActionResult> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_AZURE, satelliteId),
  appSaveTelemetryOtlp: (
    satelliteId: string,
    input: RemoteTelemetryOtlpConfigInput,
    ack?: RemoteTelemetrySaveAcknowledgements,
  ): Promise<RemoteTelemetryEnableResult> =>
    ack !== undefined
      ? ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_OTLP, satelliteId, input, ack)
      : ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_OTLP, satelliteId, input),
  appClearTelemetryOtlp: (satelliteId: string): Promise<RemoteTelemetryActionResult> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_OTLP, satelliteId),
  appGetTelemetryBackfillOffer: (satelliteId: string, destination: TelemetryDestinationKind): Promise<BackfillOffer | null> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_BACKFILL_OFFER, satelliteId, destination),
  appGetTelemetryBackfillStatus: (satelliteId: string, destination: TelemetryDestinationKind): Promise<BackfillStatus | null> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_BACKFILL_STATUS, satelliteId, destination),
  appStartTelemetryBackfill: (
    satelliteId: string,
    destination: TelemetryDestinationKind,
    range: BackfillRange,
  ): Promise<RemoteBackfillStartResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_START_TELEMETRY_BACKFILL, satelliteId, destination, range),
  appCancelTelemetryBackfill: (satelliteId: string, destination: TelemetryDestinationKind): Promise<void> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_CANCEL_TELEMETRY_BACKFILL, satelliteId, destination),
  appDismissTelemetryBackfill: (satelliteId: string, destination: TelemetryDestinationKind): Promise<void> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.APP_DISMISS_TELEMETRY_BACKFILL, satelliteId, destination),
  annexGetSettings: (satelliteId: string): Promise<AnnexSettings> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.ANNEX_GET_SETTINGS, satelliteId),
  annexListNetworkMembers: (satelliteId: string): Promise<RemoteAnnexNetworkMembersResult> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.ANNEX_LIST_NETWORK_MEMBERS, satelliteId),
  annexRenameDevice: (satelliteId: string, fingerprint: string, name: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.ANNEX_RENAME_DEVICE, satelliteId, fingerprint, name),
  agentReorder: (satelliteId: string, projectId: string, orderedIds: string[]) =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_REORDER, satelliteId, projectId, orderedIds),
  canvasMutation: (satelliteId: string, projectId: string, canvasId: string, scope: string, mutation: unknown): Promise<void> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.CANVAS_MUTATION, satelliteId, projectId, canvasId, scope, mutation),
  gpGet: (satelliteId: string, groupProjectId: string): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_GET, satelliteId, groupProjectId),
  gpUpdate: (satelliteId: string, groupProjectId: string, fields: { name?: string; description?: string; instructions?: string; metadata?: Record<string, unknown> }): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_UPDATE, satelliteId, groupProjectId, fields),
  gpBulletinDigest: (satelliteId: string, groupProjectId: string, since?: string | Record<string, string>): Promise<unknown[]> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_BULLETIN_DIGEST, satelliteId, groupProjectId, since),
  gpBulletinTopic: (satelliteId: string, groupProjectId: string, topic: string, since?: string, limit?: number): Promise<unknown[]> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_BULLETIN_TOPIC, satelliteId, groupProjectId, topic, since, limit),
  gpBulletinAll: (satelliteId: string, groupProjectId: string, since?: string, limit?: number): Promise<unknown[]> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_BULLETIN_ALL, satelliteId, groupProjectId, since, limit),
  gpBulletinPost: (satelliteId: string, groupProjectId: string, sender: string, topic: string, body: string): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_BULLETIN_POST, satelliteId, groupProjectId, sender, topic, body),
  gpShoulderTap: (satelliteId: string, groupProjectId: string, targetAgentId: string | null, message: string, sender?: string): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_SHOULDER_TAP, satelliteId, groupProjectId, targetAgentId, message, sender),
  gpDeleteMessage: (satelliteId: string, groupProjectId: string, topic: string, messageId: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_DELETE_MESSAGE, satelliteId, groupProjectId, topic, messageId),
  gpDeleteTopic: (satelliteId: string, groupProjectId: string, topic: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_DELETE_TOPIC, satelliteId, groupProjectId, topic),
  gpSetTopicProtection: (satelliteId: string, groupProjectId: string, topic: string, isProtected: boolean): Promise<boolean> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_SET_TOPIC_PROTECTION, satelliteId, groupProjectId, topic, isProtected),
  gpInjectMessage: (satelliteId: string, agentId: string, message: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_INJECT_MESSAGE, satelliteId, agentId, message),
  gpSetPolling: (satelliteId: string, groupProjectId: string, enabled: boolean): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_SET_POLLING, satelliteId, groupProjectId, enabled),
  gpGetRoles: (satelliteId: string, groupProjectId: string): Promise<HumanGroupRolesView> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_GET_ROLES, satelliteId, groupProjectId),
  gpSetRole: (satelliteId: string, groupProjectId: string, agentId: string, role: 'lead' | 'admin', mode: 'allow' | 'ask' | 'off', revision: string): Promise<HumanGroupRolesView> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_SET_ROLE, satelliteId, groupProjectId, agentId, role, mode, revision),
  gpAddMember: (satelliteId: string, groupProjectId: string, agentId: string): Promise<GroupProjectMembershipView> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_ADD_MEMBER, satelliteId, groupProjectId, agentId),
  gpExcludeMember: (satelliteId: string, groupProjectId: string, agentId: string): Promise<GroupProjectMembershipView> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_EXCLUDE_MEMBER, satelliteId, groupProjectId, agentId),
  gpConfirmUnlinkedMembers: (satelliteId: string, groupProjectId: string, confirmLeaving: string[]): Promise<GroupProjectMembershipView> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_CONFIRM_UNLINKED_MEMBERS, satelliteId, groupProjectId, { confirmLeaving }),
  gpSetAutomaticMembership: (satelliteId: string, groupProjectId: string, options: Pick<GroupProjectMembershipOptions, 'autoJoin' | 'includeLinkedComputers'>): Promise<GroupProjectMembershipView> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_SET_AUTOMATIC_MEMBERSHIP, satelliteId, groupProjectId, options),
  gpCreateHosts: (satelliteId: string): Promise<GroupProjectCreateHost[]> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_CREATE_HOSTS, satelliteId),
  gpCreateOnHost: (satelliteId: string, host: string, name: string, options?: GroupProjectCreateOptions, retryOf?: string): Promise<RemoteCreateOutcome> =>
    retryOf !== undefined
      ? ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_CREATE_ON_HOST, satelliteId, host, name, options, retryOf)
      : options !== undefined
        ? ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_CREATE_ON_HOST, satelliteId, host, name, options)
        : ipcRenderer.invoke(IPC.ANNEX_CLIENT.GP_CREATE_ON_HOST, satelliteId, host, name),
  forgetSatellite: (fingerprint: string) =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.FORGET_SATELLITE, fingerprint),
  /** A host name or address to reach a satellite at, such as its tailnet name; empty clears it (#3058). */
  setSatelliteHost: (fingerprint: string, host: string): Promise<{ ok: true } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.SET_SATELLITE_HOST, fingerprint, host),
  forgetAllSatellites: () =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.FORGET_ALL_SATELLITES),
  getDiscovered: () =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.GET_DISCOVERED),
  pairWith: (fingerprint: string, pin: string) =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PAIR_WITH, fingerprint, pin),
  /** Reads a discovered service's certificate so its code can be compared before pairing. */
  probeService: (fingerprint: string): Promise<{ success: boolean; certFingerprint?: string; error?: string }> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PROBE_SERVICE, fingerprint),
  /** Pairs using another computer's pairing link. */
  pairWithLink: (link: string, addressOverride?: string): Promise<{ success: boolean; error?: string; alias?: string }> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PAIR_WITH_LINK, link, addressOverride),
  pairWithEndpoint: (address: string, pin: string, certificateFingerprint: string): Promise<{ success: boolean; error?: string; alias?: string }> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PAIR_WITH_ENDPOINT, address, pin, certificateFingerprint),
  onSatellitesChanged: (callback: (satellites: unknown[]) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, sats: Parameters<typeof callback>[0]) => callback(sats);
    ipcRenderer.on(IPC.ANNEX_CLIENT.SATELLITES_CHANGED, listener);
    return () => { ipcRenderer.removeListener(IPC.ANNEX_CLIENT.SATELLITES_CHANGED, listener); };
  },
  onDiscoveredChanged: (callback: (services: unknown[]) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: Parameters<typeof callback>[0]) => callback(data);
    ipcRenderer.on(IPC.ANNEX_CLIENT.DISCOVERED_CHANGED, listener);
    return () => { ipcRenderer.removeListener(IPC.ANNEX_CLIENT.DISCOVERED_CHANGED, listener); };
  },
  onSatelliteEvent: (callback: (event: { satelliteId: string; type: string; payload: unknown }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: Parameters<typeof callback>[0]) => callback(data);
    ipcRenderer.on(IPC.ANNEX_CLIENT.SATELLITE_EVENT, listener);
    return () => { ipcRenderer.removeListener(IPC.ANNEX_CLIENT.SATELLITE_EVENT, listener); };
  },
  hostAvailability: (target: HostAvailabilityTarget): Promise<HostAvailability> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.HOST_AVAILABILITY, target),
  changeHostAvailability: (target: HostAvailabilityTarget, change: HostAvailabilityChange): Promise<HostAvailabilityResult> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.HOST_AVAILABILITY, target, change),

  startupStatus: (fingerprint: string): Promise<import('../shared/startup-status').StartupStatus> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.STARTUP_STATUS, fingerprint),
  relationshipView: (host: string, selection: RelationshipSelection): Promise<RelationshipView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.RELATIONSHIP_VIEW, host, selection),
  relationshipAdmit: (host: string, selection: RelationshipSelection, readToken: string, action: RelationshipAction): Promise<RelationshipAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.RELATIONSHIP_ADMIT, host, selection, readToken, action),
  relationshipSubmit: (host: string, admission: RelationshipAdmission): Promise<RelationshipOutcome> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.RELATIONSHIP_SUBMIT, host, admission),
  relationshipStatus: (host: string, admission: RelationshipAdmission): Promise<RelationshipOutcome> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.RELATIONSHIP_STATUS, host, admission),
  soundPackImportCapabilities: (host: string): Promise<SoundPackImportCapabilities> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.SOUND_PACK_IMPORTS, host, 'capabilities'),
  soundPackImportCatalog: (host: string): Promise<SoundPackImportCatalog> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.SOUND_PACK_IMPORTS, host, 'catalog'),
  soundPackImportReview: (host: string, input: SoundPackImportInput): Promise<SoundPackImportAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.SOUND_PACK_IMPORTS, host, 'review', input),
  soundPackImportSubmit: (host: string, input: SoundPackImportCommit): Promise<SoundPackImportReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.SOUND_PACK_IMPORTS, host, 'submit', input),
  soundPackImportOutcome: (host: string, operation: string): Promise<SoundPackImportReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.SOUND_PACK_IMPORTS, host, 'status', operation),
  agentHelperTemplateRead: (host: string, target: AgentHelperTemplateTarget): Promise<AgentHelperTemplateView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_HELPER_TEMPLATE, host, 'read', target),
  agentHelperTemplateAdmit: (host: string, change: AgentHelperTemplateChange): Promise<AgentHelperTemplateAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_HELPER_TEMPLATE, host, 'admit', change),
  agentHelperTemplateSubmit: (host: string, target: AgentHelperTemplateTarget, admission: AgentHelperTemplateAdmission): Promise<AgentHelperTemplateReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_HELPER_TEMPLATE, host, 'submit', { target, ...admission }),
  agentHelperTemplateOutcome: (host: string, target: AgentHelperTemplateTarget, operation: string): Promise<AgentHelperTemplateReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_HELPER_TEMPLATE, host, 'status', { target, operation }),
  checkpointRead: (host: string, target: CheckpointTarget): Promise<CheckpointView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.CHECKPOINT_OPERATION, host, 'read', target),
  checkpointReview: (host: string, change: CheckpointChange): Promise<CheckpointAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.CHECKPOINT_OPERATION, host, 'review', change),
  checkpointSubmit: (host: string, target: CheckpointTarget, admission: { operation: string; admission: string }): Promise<CheckpointReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.CHECKPOINT_OPERATION, host, 'submit', { target, operation: admission.operation, admission: admission.admission }),
  checkpointOutcome: (host: string, target: CheckpointTarget, operation: string): Promise<CheckpointReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.CHECKPOINT_OPERATION, host, 'status', { target, operation }),
  agentIconRead: (host: string, target: AgentIconTarget): Promise<AgentIconView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_ICON, host, 'read', target),
  agentIconReview: (host: string, change: AgentIconChange): Promise<AgentIconAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_ICON, host, 'review', change),
  agentIconSubmit: (host: string, target: AgentIconTarget, admission: { operation: string; admission: string }): Promise<AgentIconReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_ICON, host, 'submit', { target, operation: admission.operation, admission: admission.admission }),
  agentIconOutcome: (host: string, target: AgentIconTarget, operation: string): Promise<AgentIconReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_ICON, host, 'status', { target, operation }),
  folderSettingsRead: (host: string): Promise<FolderSettingsView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.FOLDER_SETTINGS, host, 'read'),
  folderSettingReview: (host: string, change: FolderSettingChange): Promise<FolderSettingAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.FOLDER_SETTINGS, host, 'review', change),
  folderSettingSubmit: (host: string, target: FolderSettingTarget, admission: { operation: string; admission: string }): Promise<FolderSettingReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.FOLDER_SETTINGS, host, 'submit', { target, operation: admission.operation, admission: admission.admission }),
  folderSettingOutcome: (host: string, target: FolderSettingTarget, operation: string): Promise<FolderSettingReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.FOLDER_SETTINGS, host, 'status', { target, operation }),
  recoverPairing: (fingerprint: string, request: PairingRecoveryRequest): Promise<PairingRecoveryResult> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.PAIRING_RECOVERY, fingerprint, request),
  terminalDropCapture: (host: string, terminal: string): Promise<LocalTerminalDropIntent> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.TERMINAL_DROP_CAPTURE, host, terminal),
  terminalDropBegin: (host: string, terminal: string, intent: LocalTerminalDropIntent, manifest: TerminalDropManifest): Promise<LocalTerminalDropOperation> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.TERMINAL_DROP_BEGIN, host, terminal, intent, manifest),
  terminalDropChunk: (host: string, admission: LocalTerminalDropOperation, index: number, offset: number, data: string): Promise<void> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.TERMINAL_DROP_CHUNK, host, admission, index, offset, data),
  terminalDropCommit: (host: string, admission: LocalTerminalDropOperation): Promise<TerminalDropReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.TERMINAL_DROP_COMMIT, host, admission),
  terminalDropStatus: (host: string, operation: string): Promise<TerminalDropReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.TERMINAL_DROP_STATUS, host, operation),
  handoffPolicyRead: (host: string, projectId: string): Promise<HandoffPolicyView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.HANDOFF_POLICY_READ, host, projectId),
  handoffPolicySubmit: (host: string, intent: HandoffPolicyIntent, change: HandoffPolicyChange): Promise<HandoffPolicyOutcome> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.HANDOFF_POLICY_SUBMIT, host, intent, change),
  handoffPolicyStatus: (host: string, intent: HandoffPolicyIntent): Promise<HandoffPolicyOutcome> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.HANDOFF_POLICY_STATUS, host, intent),
  fileWatchStart: (host: string, watch: string, intent: RemoteFileWatchIntent): Promise<void> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.FILE_WATCH_START, host, watch, intent),
  fileWatchStop: (watch: string): Promise<void> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.FILE_WATCH_STOP, watch),
  onFileWatchEvent: (callback: (update: RemoteFileWatchUpdate) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, update: RemoteFileWatchUpdate) => callback(update);
    ipcRenderer.on(IPC.ANNEX_CLIENT.FILE_WATCH_EVENT, handler);
    return () => { ipcRenderer.removeListener(IPC.ANNEX_CLIENT.FILE_WATCH_EVENT, handler); };
  },
  agentInstructionsRead: (host: string, target: import('../shared/remote-agent-instructions').AgentInstructionsTarget): Promise<import('../shared/remote-agent-instructions').LocalAgentInstructionsView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_INSTRUCTIONS, host, 'read', target),
  agentInstructionsReview: (host: string, change: import('../shared/remote-agent-instructions').LocalAgentInstructionsChange): Promise<import('../shared/remote-agent-instructions').AgentInstructionsAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_INSTRUCTIONS, host, 'review', change),
  agentInstructionsSubmit: (host: string, target: import('../shared/remote-agent-instructions').AgentInstructionsTarget, admission: { operation: string; admission: string }): Promise<import('../shared/remote-agent-instructions').AgentInstructionsReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_INSTRUCTIONS, host, 'submit', { target, operation: admission.operation, admission: admission.admission }),
  agentInstructionsOutcome: (host: string, target: import('../shared/remote-agent-instructions').AgentInstructionsTarget, operation: string): Promise<import('../shared/remote-agent-instructions').AgentInstructionsReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_INSTRUCTIONS, host, 'status', { target, operation }),
  deletePatchSupport: (host: string): ReturnType<import('../shared/delete-patch-controller').DeletePatchControllerBridge['deletePatchSupport']> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.DELETE_PATCH_SUPPORT, host),
  deletePatchPrepare: (host: string, selection: import('../shared/delete-patch-command').DeletePatchSelection, commandId: string): ReturnType<import('../shared/delete-patch-controller').DeletePatchControllerBridge['deletePatchPrepare']> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.DELETE_PATCH_PREPARE, host, selection, commandId),
  deletePatchSubmit: (host: string, commandId: string): ReturnType<import('../shared/delete-patch-controller').DeletePatchControllerBridge['deletePatchSubmit']> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.DELETE_PATCH_SUBMIT, host, commandId),
  deletePatchStatus: (host: string, commandId: string): ReturnType<import('../shared/delete-patch-controller').DeletePatchControllerBridge['deletePatchStatus']> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.DELETE_PATCH_STATUS, host, commandId),
  deletePatchRead: (host: string, commandId: string, reference: import('../shared/delete-patch-command').DeletePatchArtifactRef, offset: number, length: number): ReturnType<import('../shared/delete-patch-controller').DeletePatchControllerBridge['deletePatchRead']> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.DELETE_PATCH_READ, host, commandId, reference, offset, length),
  deletePatchSave: (host: string, commandId: string, reference: import('../shared/delete-patch-command').DeletePatchArtifactRef): ReturnType<import('../shared/delete-patch-controller').DeletePatchControllerBridge['deletePatchSave']> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.DELETE_PATCH_SAVE, host, commandId, reference),
  agentProviderSkillsInventory: (host: string, target: import('../shared/remote-agent-provider-skills').AgentProviderSkillsAgent): Promise<import('../shared/remote-agent-provider-skills').AgentProviderSkillsInventory> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_PROVIDER_SKILLS, host, 'inventory', target),
  agentProviderSkillsRead: (host: string, target: import('../shared/remote-agent-provider-skills').AgentProviderSkillsTarget): Promise<import('../shared/remote-agent-provider-skills').LocalAgentProviderSkillsView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_PROVIDER_SKILLS, host, 'read', target),
  agentProviderSkillsReview: (host: string, change: import('../shared/remote-agent-provider-skills').LocalAgentProviderSkillsChange): Promise<import('../shared/remote-agent-provider-skills').AgentProviderSkillsAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_PROVIDER_SKILLS, host, 'review', change),
  agentProviderSkillsSubmit: (host: string, target: import('../shared/remote-agent-provider-skills').AgentProviderSkillsTarget, admission: { operation: string; admission: string }): Promise<import('../shared/remote-agent-provider-skills').AgentProviderSkillsReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_PROVIDER_SKILLS, host, 'submit', { target, operation: admission.operation, admission: admission.admission }),
  agentProviderSkillsOutcome: (host: string, target: import('../shared/remote-agent-provider-skills').AgentProviderSkillsTarget, operation: string): Promise<import('../shared/remote-agent-provider-skills').AgentProviderSkillsReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_PROVIDER_SKILLS, host, 'status', { target, operation }),
  managedTemplatesRead: (host: string, target: import('../shared/remote-managed-templates').TemplateTarget): Promise<import('../shared/remote-managed-templates').LocalTemplateView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_TEMPLATES, host, 'read', target),
  managedTemplatesReview: (host: string, change: import('../shared/remote-managed-templates').LocalTemplateChange): Promise<import('../shared/remote-managed-templates').TemplateAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_TEMPLATES, host, 'review', change),
  managedTemplatesSubmit: (host: string, target: import('../shared/remote-managed-templates').TemplateTarget, admission: { operation: string; admission: string }): Promise<import('../shared/remote-managed-templates').TemplateReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_TEMPLATES, host, 'submit', { target, operation: admission.operation, admission: admission.admission }),
  managedTemplatesOutcome: (host: string, target: import('../shared/remote-managed-templates').TemplateTarget, operation: string): Promise<import('../shared/remote-managed-templates').TemplateReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_TEMPLATES, host, 'status', { target, operation }),
  managedSetupRead: (host: string, target: import('../shared/remote-managed-setup').ManagedSetupTarget): Promise<import('../shared/remote-managed-setup').LocalManagedSetupView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_SETUP, host, 'read', target),
  managedSetupReview: (host: string, change: import('../shared/remote-managed-setup').LocalManagedSetupChange): Promise<import('../shared/remote-managed-setup').ManagedSetupAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_SETUP, host, 'review', change),
  managedSetupSubmit: (host: string, target: import('../shared/remote-managed-setup').ManagedSetupTarget, admission: { operation: string; admission: string }): Promise<import('../shared/remote-managed-setup').ManagedSetupReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_SETUP, host, 'submit', { target, operation: admission.operation, admission: admission.admission }),
  managedSetupOutcome: (host: string, target: import('../shared/remote-managed-setup').ManagedSetupTarget, operation: string): Promise<import('../shared/remote-managed-setup').ManagedSetupReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_SETUP, host, 'status', { target, operation }),
  managedPartsRead: (host: string, target: import('../shared/remote-managed-parts').ManagedPartTarget): Promise<import('../shared/remote-managed-parts').LocalManagedPartView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_PARTS, host, 'read', target),
  managedPartsReview: (host: string, change: import('../shared/remote-managed-parts').LocalManagedPartChange): Promise<import('../shared/remote-managed-parts').ManagedPartAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_PARTS, host, 'review', change),
  managedPartsSubmit: (host: string, target: import('../shared/remote-managed-parts').ManagedPartTarget, admission: { operation: string; admission: string }): Promise<import('../shared/remote-managed-parts').ManagedPartReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_PARTS, host, 'submit', { target, operation: admission.operation, admission: admission.admission }),
  managedPartsOutcome: (host: string, target: import('../shared/remote-managed-parts').ManagedPartTarget, operation: string): Promise<import('../shared/remote-managed-parts').ManagedPartReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_PARTS, host, 'status', { target, operation }),
  managedSkillsRead: (host: string, target: import('../shared/remote-managed-parts').ManagedPartTarget): Promise<import('../shared/remote-managed-payloads').LocalManagedSkillView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_SKILLS, host, 'read', target),
  managedSkillsReview: (host: string, change: import('../shared/remote-managed-payloads').LocalManagedSkillChange): Promise<import('../shared/remote-managed-payloads').ManagedSkillAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_SKILLS, host, 'review', change),
  managedSkillsSubmit: (host: string, target: import('../shared/remote-managed-parts').ManagedPartTarget, admission: { operation: string; admission: string }): Promise<import('../shared/remote-managed-payloads').ManagedSkillReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_SKILLS, host, 'submit', { target, operation: admission.operation, admission: admission.admission }),
  managedSkillsOutcome: (host: string, target: import('../shared/remote-managed-parts').ManagedPartTarget, operation: string): Promise<import('../shared/remote-managed-payloads').ManagedSkillReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_SKILLS, host, 'status', { target, operation }),
  managedMcpsRead: (host: string, target: import('../shared/remote-managed-parts').ManagedPartTarget): Promise<import('../shared/remote-managed-mcps').LocalManagedMcpView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_MCPS, host, 'read', target),
  managedMcpsReview: (host: string, change: import('../shared/remote-managed-mcps').LocalManagedMcpChange): Promise<import('../shared/remote-managed-mcps').ManagedMcpAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_MCPS, host, 'review', change),
  managedMcpsSubmit: (host: string, target: import('../shared/remote-managed-parts').ManagedPartTarget, admission: { operation: string; admission: string }): Promise<import('../shared/remote-managed-mcps').ManagedMcpReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_MCPS, host, 'submit', { target, operation: admission.operation, admission: admission.admission }),
  managedMcpsOutcome: (host: string, target: import('../shared/remote-managed-parts').ManagedPartTarget, operation: string): Promise<import('../shared/remote-managed-mcps').ManagedMcpReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_MCPS, host, 'status', { target, operation }),
  agentLaunchCatalogRead: (host: string, target: import('../shared/remote-agent-launch-catalog').AgentLaunchCatalogTarget): Promise<import('../shared/remote-agent-launch-catalog').AgentLaunchCatalogView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_LAUNCH_CATALOG, host, target),
  agentProviderMcpRead: (host: string, target: import('../shared/remote-agent-provider-mcp').AgentProviderMcpTarget): Promise<import('../shared/remote-agent-provider-mcp').LocalAgentProviderMcpView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_PROVIDER_MCP, host, 'read', target),
  agentProviderMcpReview: (host: string, change: import('../shared/remote-agent-provider-mcp').LocalAgentProviderMcpChange): Promise<import('../shared/remote-agent-provider-mcp').AgentProviderMcpAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_PROVIDER_MCP, host, 'review', change),
  agentProviderMcpSubmit: (host: string, target: import('../shared/remote-agent-provider-mcp').AgentProviderMcpTarget, admission: { operation: string; admission: string }): Promise<import('../shared/remote-agent-provider-mcp').AgentProviderMcpReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_PROVIDER_MCP, host, 'submit', { target, operation: admission.operation, admission: admission.admission }),
  agentProviderMcpOutcome: (host: string, target: import('../shared/remote-agent-provider-mcp').AgentProviderMcpTarget, operation: string): Promise<import('../shared/remote-agent-provider-mcp').AgentProviderMcpReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_PROVIDER_MCP, host, 'status', { target, operation }),
  agentPermissionsRead: (host: string, target: import('../shared/remote-agent-permissions').AgentPermissionsTarget): Promise<import('../shared/remote-agent-permissions').LocalAgentPermissionsView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_PERMISSIONS, host, 'read', target),
  agentPermissionsReview: (host: string, change: import('../shared/remote-agent-permissions').LocalAgentPermissionsChange): Promise<import('../shared/remote-agent-permissions').AgentPermissionsAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_PERMISSIONS, host, 'review', change),
  agentPermissionsSubmit: (host: string, target: import('../shared/remote-agent-permissions').AgentPermissionsTarget, admission: { operation: string; admission: string }): Promise<import('../shared/remote-agent-permissions').AgentPermissionsReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_PERMISSIONS, host, 'submit', { target, operation: admission.operation, admission: admission.admission }),
  agentPermissionsOutcome: (host: string, target: import('../shared/remote-agent-permissions').AgentPermissionsTarget, operation: string): Promise<import('../shared/remote-agent-permissions').AgentPermissionsReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_PERMISSIONS, host, 'status', { target, operation }),
  managedCreatePart: (satelliteId: string, input: import('../shared/remote-managed-writes').RemoteCreateManagedPartInput): Promise<import('../shared/remote-managed-reads').RemoteManagedPartSummary> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_CREATE_PART, satelliteId, input),
  managedUpdatePart: (satelliteId: string, partId: string, input: import('../shared/remote-managed-writes').RemoteUpdateManagedPartInput): Promise<import('../shared/remote-managed-reads').RemoteManagedPartSummary> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PART, satelliteId, partId, input),
  managedForkPart: (satelliteId: string, partId: string, input?: import('../shared/remote-managed-writes').RemoteForkManagedPartInput): Promise<import('../shared/remote-managed-reads').RemoteManagedPartSummary> =>
    input !== undefined
      ? ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_FORK_PART, satelliteId, partId, input)
      : ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_FORK_PART, satelliteId, partId),
  managedDeletePart: (satelliteId: string, partId: string, input: import('../shared/remote-managed-writes').RemoteDeleteManagedPartInput): Promise<void> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_DELETE_PART, satelliteId, partId, input),
  managedRestorePartRevision: (satelliteId: string, partId: string, input: import('../shared/remote-managed-writes').RemoteRestorePartRevisionInput): Promise<import('../shared/remote-managed-reads').RemoteManagedPartSummary> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_RESTORE_PART_REVISION, satelliteId, partId, input),
  managedDeleteTemplate: (satelliteId: string, templateId: string): Promise<void> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_DELETE_TEMPLATE, satelliteId, templateId),
  managedTemplateFromAgent: (satelliteId: string, projectId: string, agentId: string, input: import('../shared/remote-managed-writes').RemoteTemplateFromAgentInput): Promise<import('../shared/managed-agents-types').ManagedTemplate> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_TEMPLATE_FROM_AGENT, satelliteId, projectId, agentId, input),
  managedCreateAgent: (satelliteId: string, projectId: string, input: import('../shared/remote-managed-writes').RemoteCreateManagedAgentInput): Promise<import('../shared/remote-managed-writes').RemoteCreatedManagedAgent> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_CREATE_AGENT, satelliteId, projectId, input),
  managedConvertAgent: (satelliteId: string, projectId: string, agentId: string, input: import('../shared/remote-managed-writes').RemoteConvertManagedAgentInput): Promise<import('../shared/managed-agents-types').ManagedAgentSetup> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_CONVERT_AGENT, satelliteId, projectId, agentId, input),
  managedUnmanageAgent: (satelliteId: string, projectId: string, agentId: string, input: import('../shared/remote-managed-writes').RemoteUnmanageAgentInput): Promise<void> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_UNMANAGE_AGENT, satelliteId, projectId, agentId, input),
  managedApplySettings: (satelliteId: string, projectId: string, agentId: string, input: import('../shared/remote-managed-writes').RemoteApplyManagedSettingsInput): Promise<void> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_APPLY_SETTINGS, satelliteId, projectId, agentId, input),
  managedSetClubhouseFeatures: (satelliteId: string, projectId: string, agentId: string, input: import('../shared/remote-managed-writes').RemoteSetClubhouseFeaturesInput): Promise<boolean> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_SET_CLUBHOUSE_FEATURES, satelliteId, projectId, agentId, input),
  managedRemovePersonaCopies: (satelliteId: string, projectId: string, agentId: string, input: import('../shared/remote-managed-writes').RemoteRemovePersonaCopiesInput): Promise<import('../shared/managed-agents-types').ManagedPersonaCopiesRemoval> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_REMOVE_PERSONA_COPIES, satelliteId, projectId, agentId, input),
  managedReviewProjectPart: (satelliteId: string, projectId: string, input: import('../shared/remote-managed-writes').RemoteReviewProjectPartInput): Promise<import('../shared/managed-agents-types').ProjectPartReview> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_REVIEW_PROJECT_PART, satelliteId, projectId, input),
  managedAddProjectPart: (satelliteId: string, projectId: string, input: import('../shared/remote-managed-writes').RemoteAddProjectPartInput): Promise<import('../shared/remote-managed-reads').RemoteManagedPartSummary> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_ADD_PROJECT_PART, satelliteId, projectId, input),
  managedUpdateProjectPart: (satelliteId: string, projectId: string, partId: string, input: import('../shared/remote-managed-writes').RemoteUpdateProjectPartInput): Promise<import('../shared/remote-managed-reads').RemoteManagedPartSummary> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PROJECT_PART, satelliteId, projectId, partId, input),
  managedKeepProjectPart: (satelliteId: string, projectId: string, partId: string, input: import('../shared/remote-managed-writes').RemoteKeepProjectPartInput): Promise<void> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_KEEP_PROJECT_PART, satelliteId, projectId, partId, input),
  managedReviewProjectTemplate: (satelliteId: string, projectId: string, input: import('../shared/remote-managed-writes').RemoteReviewProjectTemplateInput): Promise<import('../shared/remote-managed-writes').RemoteProjectTemplateReview> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_REVIEW_PROJECT_TEMPLATE, satelliteId, projectId, input),
  managedAddProjectTemplate: (satelliteId: string, projectId: string, input: import('../shared/remote-managed-writes').RemoteAddProjectTemplateInput): Promise<import('../shared/managed-agents-types').ManagedTemplate> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_ADD_PROJECT_TEMPLATE, satelliteId, projectId, input),
  managedUpdateProjectTemplate: (satelliteId: string, projectId: string, templateId: string, input: import('../shared/remote-managed-writes').RemoteUpdateProjectTemplateInput): Promise<import('../shared/remote-managed-writes').RemoteUpdateProjectTemplateResponse> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PROJECT_TEMPLATE, satelliteId, projectId, templateId, input),
  managedKeepProjectTemplate: (satelliteId: string, projectId: string, templateId: string, input: import('../shared/remote-managed-writes').RemoteKeepProjectTemplateInput): Promise<void> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_KEEP_PROJECT_TEMPLATE, satelliteId, projectId, templateId, input),
  projectClubhouseFiles: (satelliteId: string, projectId: string): Promise<string[]> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PROJECT_CLUBHOUSE_FILES, satelliteId, projectId),
  projectWriteLaunchWrapper: (satelliteId: string, projectId: string, wrapper: import('../shared/types').LaunchWrapperConfig | null): Promise<import('../shared/remote-project-management').RemoteLaunchWrapperWriteResult> =>
    wrapper === null
      ? ipcRenderer.invoke(IPC.ANNEX_CLIENT.PROJECT_WRITE_LAUNCH_WRAPPER, satelliteId, projectId)
      : ipcRenderer.invoke(IPC.ANNEX_CLIENT.PROJECT_WRITE_LAUNCH_WRAPPER, satelliteId, projectId, wrapper),
  projectWriteMcpCatalog: (satelliteId: string, projectId: string, catalog: import('../shared/types').McpCatalogEntry[]): Promise<{ count: number }> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PROJECT_WRITE_MCP_CATALOG, satelliteId, projectId, catalog),
  projectWriteDefaultMcps: (satelliteId: string, projectId: string, mcpIds: string[]): Promise<string[]> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PROJECT_WRITE_DEFAULT_MCPS, satelliteId, projectId, mcpIds),
  projectLinksApply: (satelliteId: string, op: import('../shared/project-links').ProjectLinksOp): Promise<import('../shared/project-links').ProjectLinksView> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PROJECT_LINKS_APPLY, satelliteId, op),
  projectReset: (satelliteId: string, projectId: string, confirmName: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PROJECT_RESET, satelliteId, projectId, confirmName),
  projectImportRetireReview: (satelliteId: string, agentId: string, importId: string, destination: string): Promise<import('../shared/project-import').ImportUserResult<import('../shared/project-import').ImportRetirementReview>> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE_REVIEW, satelliteId, agentId, importId, destination),
  projectImportRetire: (satelliteId: string, reviewId: string): Promise<import('../shared/project-import').ImportUserResult<import('../shared/project-import').ImportStatus>> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE, satelliteId, reviewId),
  },
};
