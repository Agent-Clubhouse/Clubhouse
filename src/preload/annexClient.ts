import { deriveOperationPreload, type HostAvailabilityPreload } from '../shared/annex-operation-binding';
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
import { subscription } from './subscription';
import type { agentParityCalls } from '../main/services/annex-agent-parity-client';
import type { appParityCalls } from '../main/services/annex-app-parity-client';
import type { projectParityCalls } from '../main/services/annex-project-parity-client';
import type { telemetryParityCalls } from '../main/services/annex-telemetry-parity-client';
import type { ControllerChatQuery, ControllerChatPage, ControllerChatSessions, ControllerReadResult } from '../shared/controller-chat';
import type { PermissionResolveOutcome } from '../shared/permission-types';
import type { RemoteActionIntent, RemoteActionReceipt, RemoteActionsCatalog, RemoteActionHistory, RemoteActionAdmission } from '../shared/remote-actions';
import type { RemoteHelperSettings, HelperSettingsAdmission, HelperSettingsIntent, HelperSettingsReceipt } from '../shared/remote-helper-settings';
import type { PairingRecoveryRequest, PairingRecoveryResult } from '../shared/annex-pairing-recovery';

import type { RemoteFileRequest, RemoteFileResults } from '../shared/annex-files';
import type { RelationshipAction, RelationshipAdmission, RelationshipOutcome, RelationshipSelection, RelationshipView } from '../shared/remote-relationships';
import type { AgentHelperTemplateTarget, AgentHelperTemplateView, AgentHelperTemplateChange, AgentHelperTemplateAdmission, AgentHelperTemplateReceipt } from '../shared/remote-agent-helper-template';
import type { AgentIconTarget, AgentIconView, AgentIconChange, AgentIconAdmission, AgentIconReceipt } from '../shared/remote-agent-icon';
import type { FolderSettingTarget, FolderSettingsView, FolderSettingChange, FolderSettingAdmission, FolderSettingReceipt } from '../shared/remote-folder-setting';

import type { LocalTerminalDropIntent, TerminalDropManifest, LocalTerminalDropOperation, TerminalDropReceipt } from '../shared/terminal-file-drop';
import type { HelperInProject } from '../shared/types';

type Agents = ReturnType<typeof agentParityCalls>;
type AppSettings = ReturnType<typeof appParityCalls>;
type Projects = ReturnType<typeof projectParityCalls>;
type Telemetry = ReturnType<typeof telemetryParityCalls>;

/** A method that passes what it is given to the client function `Call`, in the main process. */
const forward = <Call extends (...args: never[]) => Promise<unknown>>(channel: string) =>
  ((...args: unknown[]) => ipcRenderer.invoke(channel, ...args)) as Call;

type ReviewedCalls<Name extends string, Target, View, Change, Admission, Receipt> =
  Record<`${Name}Read`, (host: string, target: Target) => Promise<View>>
  & Record<`${Name}Review`, (host: string, change: Change) => Promise<Admission>>
  & Record<`${Name}Submit`, (host: string, target: Target, admission: { operation: string; admission: string }) => Promise<Receipt>>
  & Record<`${Name}Outcome`, (host: string, target: Target, operation: string) => Promise<Receipt>>;

/** The four calls of a change the other computer reviews before it applies. */
const reviewed = <Name extends string, Target, View, Change, Admission, Receipt>(name: Name, channel: string) => ({
  [`${name}Read`]: (host: string, target: Target) => ipcRenderer.invoke(channel, host, 'read', target),
  [`${name}Review`]: (host: string, change: Change) => ipcRenderer.invoke(channel, host, 'review', change),
  [`${name}Submit`]: (host: string, target: Target, { operation, admission }: { operation: string; admission: string }) =>
    ipcRenderer.invoke(channel, host, 'submit', { target, operation, admission }),
  [`${name}Outcome`]: (host: string, target: Target, operation: string) => ipcRenderer.invoke(channel, host, 'status', { target, operation }),
}) as unknown as ReviewedCalls<Name, Target, View, Change, Admission, Receipt>;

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
  sessionTranscript: forward<Agents['requestSessionTranscript']>(IPC.ANNEX_CLIENT.SESSION_TRANSCRIPT),
  sessionSummary: forward<Agents['requestSessionSummary']>(IPC.ANNEX_CLIENT.SESSION_SUMMARY),
  agentCreateDurable: forward<Agents['requestCreateDurable']>(IPC.ANNEX_CLIENT.AGENT_CREATE_DURABLE),
  agentDeleteDurable: (satelliteId: string, projectId: string, agentId: string, mode: string, helpers?: 'dispose' | 'keep'): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_DELETE_DURABLE, satelliteId, projectId, agentId, mode, helpers),
  agentWorktreeStatus: forward<Agents['requestWorktreeStatus']>(IPC.ANNEX_CLIENT.AGENT_WORKTREE_STATUS),
  agentListHelpers: (satelliteId: string, projectId: string, agentId: string, recursive?: boolean, includeDisposed?: boolean): Promise<HelperInProject[]> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_LIST_HELPERS, satelliteId, projectId, agentId, recursive, includeDisposed),
  agentDeleteHelpersPreview: forward<Agents['requestAgentDeleteHelpersPreview']>(IPC.ANNEX_CLIENT.AGENT_DELETE_HELPERS_PREVIEW),
  agentGetGrants: forward<Agents['requestAgentGrants']>(IPC.ANNEX_CLIENT.AGENT_GET_GRANTS),
  agentGetGrantTools: forward<Agents['requestAgentGrantTools']>(IPC.ANNEX_CLIENT.AGENT_GET_GRANT_TOOLS),
  agentBackupInfo: forward<Agents['requestAgentBackupInfo']>(IPC.ANNEX_CLIENT.AGENT_BACKUP_INFO),
  agentTurnOffOrchestration: forward<Agents['requestTurnOffOrchestration']>(IPC.ANNEX_CLIENT.AGENT_TURN_OFF_ORCHESTRATION),
  agentUpdateSessionName: forward<Agents['requestUpdateSessionName']>(IPC.ANNEX_CLIENT.AGENT_UPDATE_SESSION_NAME),
  agentSetGrant: forward<Agents['requestSetAgentGrant']>(IPC.ANNEX_CLIENT.AGENT_SET_GRANT),
  agentResetGrants: forward<Agents['requestResetAgentGrants']>(IPC.ANNEX_CLIENT.AGENT_RESET_GRANTS),
  agentUndoGrantChange: forward<Agents['requestUndoAgentGrantChange']>(IPC.ANNEX_CLIENT.AGENT_UNDO_GRANT_CHANGE),
  agentRestoreFromBackup: forward<Agents['requestRestoreFromBackup']>(IPC.ANNEX_CLIENT.AGENT_RESTORE_FROM_BACKUP),
  appGetLoggingSettings: forward<AppSettings['requestAppLoggingSettings']>(IPC.ANNEX_CLIENT.APP_GET_LOGGING_SETTINGS),
  appSaveLoggingSettings: forward<AppSettings['requestSaveAppLoggingSettings']>(IPC.ANNEX_CLIENT.APP_SAVE_LOGGING_SETTINGS),
  appGetLoggingNamespaces: forward<AppSettings['requestAppLoggingNamespaces']>(IPC.ANNEX_CLIENT.APP_GET_LOGGING_NAMESPACES),
  appGetTheme: forward<AppSettings['requestAppTheme']>(IPC.ANNEX_CLIENT.APP_GET_THEME),
  appGetOrchestratorSettings: forward<AppSettings['requestAppOrchestratorSettings']>(IPC.ANNEX_CLIENT.APP_GET_ORCHESTRATOR_SETTINGS),
  appGetHeadlessSettings: forward<AppSettings['requestAppHeadlessSettings']>(IPC.ANNEX_CLIENT.APP_GET_HEADLESS_SETTINGS),
  appGetUsageSummary: forward<AppSettings['requestAppUsageSummary']>(IPC.ANNEX_CLIENT.APP_GET_USAGE_SUMMARY),
  appSaveTheme: forward<AppSettings['requestSaveAppTheme']>(IPC.ANNEX_CLIENT.APP_SAVE_THEME),
  appSaveOrchestratorSettings: forward<AppSettings['requestSaveAppOrchestratorSettings']>(IPC.ANNEX_CLIENT.APP_SAVE_ORCHESTRATOR_SETTINGS),
  appSetOrchestratorHookServer: forward<AppSettings['requestSetAppOrchestratorHookServer']>(IPC.ANNEX_CLIENT.APP_SET_ORCHESTRATOR_HOOK_SERVER),
  appSaveHeadlessSettings: forward<AppSettings['requestSaveAppHeadlessSettings']>(IPC.ANNEX_CLIENT.APP_SAVE_HEADLESS_SETTINGS),
  appGetDefaultAccess: forward<AppSettings['requestAppDefaultAccess']>(IPC.ANNEX_CLIENT.APP_GET_DEFAULT_ACCESS),
  appSetDefaultAccess: forward<AppSettings['requestSetAppDefaultAccess']>(IPC.ANNEX_CLIENT.APP_SET_DEFAULT_ACCESS),
  appGetFeedbackStatus: forward<AppSettings['requestAppFeedbackStatus']>(IPC.ANNEX_CLIENT.APP_GET_FEEDBACK_STATUS),
  appConnectFeedback: forward<AppSettings['requestConnectAppFeedback']>(IPC.ANNEX_CLIENT.APP_CONNECT_FEEDBACK),
  appDisconnectFeedback: forward<AppSettings['requestDisconnectAppFeedback']>(IPC.ANNEX_CLIENT.APP_DISCONNECT_FEEDBACK),
  appReleaseHeldFeedback: forward<AppSettings['requestReleaseHeldAppFeedback']>(IPC.ANNEX_CLIENT.APP_RELEASE_HELD_FEEDBACK),
  appClearHeldFeedback: forward<AppSettings['requestClearHeldAppFeedback']>(IPC.ANNEX_CLIENT.APP_CLEAR_HELD_FEEDBACK),
  appGetTelemetryStatus: forward<Telemetry['requestAppTelemetryStatus']>(IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_STATUS),
  appSaveTelemetryAzure: forward<Telemetry['requestAppTelemetrySaveAzure']>(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_AZURE),
  appClearTelemetryAzure: forward<Telemetry['requestAppTelemetryClearAzure']>(IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_AZURE),
  appSaveTelemetryOtlp: forward<Telemetry['requestAppTelemetrySaveOtlp']>(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_OTLP),
  appClearTelemetryOtlp: forward<Telemetry['requestAppTelemetryClearOtlp']>(IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_OTLP),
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
  onSatellitesChanged: subscription<[satellites: unknown[]]>(IPC.ANNEX_CLIENT.SATELLITES_CHANGED),
  onDiscoveredChanged: subscription<[services: unknown[]]>(IPC.ANNEX_CLIENT.DISCOVERED_CHANGED),
  onSatelliteEvent: subscription<[event: { satelliteId: string; type: string; payload: unknown }]>(IPC.ANNEX_CLIENT.SATELLITE_EVENT),
  ...deriveOperationPreload<HostAvailabilityPreload>('host-availability',
    (channel, ...args) => ipcRenderer.invoke(channel, ...args), IPC.ANNEX_CLIENT.HOST_AVAILABILITY),

  startupStatus: (fingerprint: string): Promise<import('../shared/startup-status').StartupStatus> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.STARTUP_STATUS, fingerprint),
  relationshipView: (host: string, selection: RelationshipSelection): Promise<RelationshipView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.RELATIONSHIP_VIEW, host, selection),
  relationshipAdmit: (host: string, selection: RelationshipSelection, readToken: string, action: RelationshipAction): Promise<RelationshipAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.RELATIONSHIP_ADMIT, host, selection, readToken, action),
  relationshipSubmit: (host: string, admission: RelationshipAdmission): Promise<RelationshipOutcome> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.RELATIONSHIP_SUBMIT, host, admission),
  relationshipStatus: (host: string, admission: RelationshipAdmission): Promise<RelationshipOutcome> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.RELATIONSHIP_STATUS, host, admission),
  agentHelperTemplateRead: (host: string, target: AgentHelperTemplateTarget): Promise<AgentHelperTemplateView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_HELPER_TEMPLATE, host, 'read', target),
  agentHelperTemplateAdmit: (host: string, change: AgentHelperTemplateChange): Promise<AgentHelperTemplateAdmission> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_HELPER_TEMPLATE, host, 'admit', change),
  agentHelperTemplateSubmit: (host: string, target: AgentHelperTemplateTarget, admission: AgentHelperTemplateAdmission): Promise<AgentHelperTemplateReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_HELPER_TEMPLATE, host, 'submit', { target, ...admission }),
  agentHelperTemplateOutcome: (host: string, target: AgentHelperTemplateTarget, operation: string): Promise<AgentHelperTemplateReceipt> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_HELPER_TEMPLATE, host, 'status', { target, operation }),
  ...reviewed<'checkpoint', CheckpointTarget, CheckpointView, CheckpointChange, CheckpointAdmission, CheckpointReceipt>('checkpoint', IPC.ANNEX_CLIENT.CHECKPOINT_OPERATION),
  ...reviewed<'agentIcon', AgentIconTarget, AgentIconView, AgentIconChange, AgentIconAdmission, AgentIconReceipt>('agentIcon', IPC.ANNEX_CLIENT.AGENT_ICON),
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
  onFileWatchEvent: subscription<[update: RemoteFileWatchUpdate]>(IPC.ANNEX_CLIENT.FILE_WATCH_EVENT),
  ...reviewed<'agentInstructions', import('../shared/remote-agent-instructions').AgentInstructionsTarget, import('../shared/remote-agent-instructions').LocalAgentInstructionsView, import('../shared/remote-agent-instructions').LocalAgentInstructionsChange, import('../shared/remote-agent-instructions').AgentInstructionsAdmission, import('../shared/remote-agent-instructions').AgentInstructionsReceipt>('agentInstructions', IPC.ANNEX_CLIENT.AGENT_INSTRUCTIONS),
  deletePatchSupport: (host: string): ReturnType<import('../shared/delete-patch-controller').DeletePatchControllerBridge['deletePatchSupport']> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.DELETE_PATCH_SUPPORT, host),
  deletePatchPrepare: (host: string, selection: import('../shared/delete-patch-command').DeletePatchSelection, commandId: string): ReturnType<import('../shared/delete-patch-controller').DeletePatchControllerBridge['deletePatchPrepare']> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.DELETE_PATCH_PREPARE, host, selection, commandId),
  deletePatchSubmit: (host: string, commandId: string): ReturnType<import('../shared/delete-patch-controller').DeletePatchControllerBridge['deletePatchSubmit']> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.DELETE_PATCH_SUBMIT, host, commandId),
  deletePatchStatus: (host: string, commandId: string): ReturnType<import('../shared/delete-patch-controller').DeletePatchControllerBridge['deletePatchStatus']> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.DELETE_PATCH_STATUS, host, commandId),
  deletePatchRead: (host: string, commandId: string, reference: import('../shared/delete-patch-command').DeletePatchArtifactRef, offset: number, length: number): ReturnType<import('../shared/delete-patch-controller').DeletePatchControllerBridge['deletePatchRead']> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.DELETE_PATCH_READ, host, commandId, reference, offset, length),
  deletePatchSave: (host: string, commandId: string, reference: import('../shared/delete-patch-command').DeletePatchArtifactRef): ReturnType<import('../shared/delete-patch-controller').DeletePatchControllerBridge['deletePatchSave']> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.DELETE_PATCH_SAVE, host, commandId, reference),
  agentProviderSkillsInventory: (host: string, target: import('../shared/remote-agent-provider-skills').AgentProviderSkillsAgent): Promise<import('../shared/remote-agent-provider-skills').AgentProviderSkillsInventory> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_PROVIDER_SKILLS, host, 'inventory', target),
  ...reviewed<'agentProviderSkills', import('../shared/remote-agent-provider-skills').AgentProviderSkillsTarget, import('../shared/remote-agent-provider-skills').LocalAgentProviderSkillsView, import('../shared/remote-agent-provider-skills').LocalAgentProviderSkillsChange, import('../shared/remote-agent-provider-skills').AgentProviderSkillsAdmission, import('../shared/remote-agent-provider-skills').AgentProviderSkillsReceipt>('agentProviderSkills', IPC.ANNEX_CLIENT.AGENT_PROVIDER_SKILLS),
  ...reviewed<'managedTemplates', import('../shared/remote-managed-templates').TemplateTarget, import('../shared/remote-managed-templates').LocalTemplateView, import('../shared/remote-managed-templates').LocalTemplateChange, import('../shared/remote-managed-templates').TemplateAdmission, import('../shared/remote-managed-templates').TemplateReceipt>('managedTemplates', IPC.ANNEX_CLIENT.MANAGED_TEMPLATES),
  managedHooks: (host: string, target: import('../shared/remote-managed-setup').ManagedSetupTarget, request: import('../shared/remote-managed-hooks').RemoteHookRequest): Promise<import('../shared/remote-managed-hooks').RemoteHookReply> =>
    ipcRenderer.invoke(IPC.ANNEX_CLIENT.MANAGED_HOOKS, host, target, request),
  ...reviewed<'managedSetup', import('../shared/remote-managed-setup').ManagedSetupTarget, import('../shared/remote-managed-setup').LocalManagedSetupView, import('../shared/remote-managed-setup').LocalManagedSetupChange, import('../shared/remote-managed-setup').ManagedSetupAdmission, import('../shared/remote-managed-setup').ManagedSetupReceipt>('managedSetup', IPC.ANNEX_CLIENT.MANAGED_SETUP),
  ...reviewed<'managedParts', import('../shared/remote-managed-parts').ManagedPartTarget, import('../shared/remote-managed-parts').LocalManagedPartView, import('../shared/remote-managed-parts').LocalManagedPartChange, import('../shared/remote-managed-parts').ManagedPartAdmission, import('../shared/remote-managed-parts').ManagedPartReceipt>('managedParts', IPC.ANNEX_CLIENT.MANAGED_PARTS),
  ...reviewed<'managedSkills', import('../shared/remote-managed-parts').ManagedPartTarget, import('../shared/remote-managed-payloads').LocalManagedSkillView, import('../shared/remote-managed-payloads').LocalManagedSkillChange, import('../shared/remote-managed-payloads').ManagedSkillAdmission, import('../shared/remote-managed-payloads').ManagedSkillReceipt>('managedSkills', IPC.ANNEX_CLIENT.MANAGED_SKILLS),
  ...reviewed<'managedMcps', import('../shared/remote-managed-parts').ManagedPartTarget, import('../shared/remote-managed-mcps').LocalManagedMcpView, import('../shared/remote-managed-mcps').LocalManagedMcpChange, import('../shared/remote-managed-mcps').ManagedMcpAdmission, import('../shared/remote-managed-mcps').ManagedMcpReceipt>('managedMcps', IPC.ANNEX_CLIENT.MANAGED_MCPS),
  agentLaunchCatalogRead: (host: string, target: import('../shared/remote-agent-launch-catalog').AgentLaunchCatalogTarget): Promise<import('../shared/remote-agent-launch-catalog').AgentLaunchCatalogView> => ipcRenderer.invoke(IPC.ANNEX_CLIENT.AGENT_LAUNCH_CATALOG, host, target),
  ...reviewed<'agentProviderMcp', import('../shared/remote-agent-provider-mcp').AgentProviderMcpTarget, import('../shared/remote-agent-provider-mcp').LocalAgentProviderMcpView, import('../shared/remote-agent-provider-mcp').LocalAgentProviderMcpChange, import('../shared/remote-agent-provider-mcp').AgentProviderMcpAdmission, import('../shared/remote-agent-provider-mcp').AgentProviderMcpReceipt>('agentProviderMcp', IPC.ANNEX_CLIENT.AGENT_PROVIDER_MCP),
  ...reviewed<'agentPermissions', import('../shared/remote-agent-permissions').AgentPermissionsTarget, import('../shared/remote-agent-permissions').LocalAgentPermissionsView, import('../shared/remote-agent-permissions').LocalAgentPermissionsChange, import('../shared/remote-agent-permissions').AgentPermissionsAdmission, import('../shared/remote-agent-permissions').AgentPermissionsReceipt>('agentPermissions', IPC.ANNEX_CLIENT.AGENT_PERMISSIONS),
  projectClubhouseFiles: forward<Projects['requestProjectClubhouseFiles']>(IPC.ANNEX_CLIENT.PROJECT_CLUBHOUSE_FILES),
  projectWriteLaunchWrapper: (satelliteId: string, projectId: string, wrapper: import('../shared/types').LaunchWrapperConfig | null): Promise<import('../shared/remote-project-management').RemoteLaunchWrapperWriteResult> =>
    wrapper === null
      ? ipcRenderer.invoke(IPC.ANNEX_CLIENT.PROJECT_WRITE_LAUNCH_WRAPPER, satelliteId, projectId)
      : ipcRenderer.invoke(IPC.ANNEX_CLIENT.PROJECT_WRITE_LAUNCH_WRAPPER, satelliteId, projectId, wrapper),
  projectWriteMcpCatalog: forward<Projects['requestProjectWriteMcpCatalog']>(IPC.ANNEX_CLIENT.PROJECT_WRITE_MCP_CATALOG),
  projectWriteDefaultMcps: forward<Projects['requestProjectWriteDefaultMcps']>(IPC.ANNEX_CLIENT.PROJECT_WRITE_DEFAULT_MCPS),
  projectReset: forward<Projects['requestProjectReset']>(IPC.ANNEX_CLIENT.PROJECT_RESET),
  projectImportRetireReview: forward<Projects['requestProjectImportRetireReview']>(IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE_REVIEW),
  projectImportRetire: forward<Projects['requestProjectImportRetire']>(IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE),
  },
};
