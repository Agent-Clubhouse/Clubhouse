import type { VoiceBrokerHeartbeat } from '../../shared/voice-broker';
import { MANAGED_MCPS_PREFIX, MANAGED_MCP_CONTROL_BYTES, isManagedMcpHeader, isLocalManagedMcpChange, isManagedMcpAdmission, isManagedMcpReceipt, type LocalManagedMcpView, type LocalManagedMcpChange, type ManagedMcpChange } from '../../shared/remote-managed-mcps';
import { encodeManagedMcpDraft, parseManagedMcpDraft } from './managed-mcp-payload';
import { finishHumanGroupRoleChange, isHumanGroupRolesView, isHumanGroupRoleChange, HUMAN_GROUP_ROLES_LIMITS, type HumanGroupRolesView, type HumanGroupRoleChange } from '../../shared/human-group-roles';
import { MANAGED_TEMPLATES_PREFIX, MANAGED_TEMPLATES_BYTES, isTemplateTarget, isTemplateView, isTemplateChange, isTemplateAdmission, isTemplateReceipt, sameTemplateTarget, type TemplateTarget, type LocalTemplateView, type LocalTemplateChange } from '../../shared/remote-managed-templates';
import { GROUP_DELETE_PREFIX as DELETE_PREFIX, GROUP_DELETE_LIMITS as DELETE_LIMITS, isGroupDeleteView, isGroupDeleteChange, isGroupDeleteAdmission, isGroupDeleteReceipt, type LocalGroupDeleteView, type LocalGroupDeleteChange, type GroupDeleteAdmission, type GroupDeleteReceipt, type GroupDeleteSummary } from '../../shared/remote-group-delete';
import { MANAGED_SKILLS_PREFIX, MANAGED_SKILL_CONTROL_BYTES, MANAGED_PAYLOAD_LIMITS, isManagedSkillHeader, isManagedPayloadChunk, isManagedPayloadDescriptor, isLocalManagedSkillChange, isManagedSkillAdmission, isManagedSkillReceipt, type LocalManagedSkillView, type LocalManagedSkillChange, type ManagedSkillChange } from '../../shared/remote-managed-payloads';
import { parseManagedSkillDraft } from './managed-skill-payload';
import { canonicalHash } from './asset-catalog/canonical-hash';
import { MANAGED_PARTS_PREFIX, MANAGED_PARTS_LIMITS, isManagedPartTarget, sameManagedPartTarget, isManagedPartView, isManagedPartChange, isManagedPartAdmission, isManagedPartReceipt, type ManagedPartTarget, type LocalManagedPartView, type LocalManagedPartChange } from '../../shared/remote-managed-parts';
import { MANAGED_SETUP_PREFIX, MANAGED_SETUP_LIMITS, isManagedSetupTarget, sameManagedSetupTarget, isManagedSetupView, isManagedSetupChange, isManagedSetupAdmission, isManagedSetupReceipt, type ManagedSetupTarget, type LocalManagedSetupView, type LocalManagedSetupChange } from '../../shared/remote-managed-setup';
import { isAgentLaunchCatalogTarget, isAgentLaunchCatalogView, isLaunchCatalog, isLaunchCatalogIds, LAUNCH_CATALOG_PREFIX, LAUNCH_CATALOG_LIMITS, type AgentLaunchCatalogTarget } from '../../shared/remote-agent-launch-catalog';
import { parseProjectLinksOp, type ProjectLinksOp, type ProjectLinksView } from '../../shared/project-links';
import type { ImportRetirementReview, ImportStatus, ImportUserResult } from '../../shared/project-import';
import type { RemoteLaunchWrapperWriteResult } from '../../shared/remote-project-management';
import { DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES } from '../../shared/delete-patch-recovery';
import { CHECKPOINT_ERROR_PREFIX, CHECKPOINT_LIMITS, isCheckpointView, isCheckpointAdmission, isCheckpointReceipt, sameCheckpointTarget, type CheckpointTarget, type CheckpointChange } from '../../shared/remote-checkpoint-operation';
import { notePairingRenewed } from './annex-pairing-renewal';
import { isAgentSessionResumeResult, type AgentSessionResumeResult } from '../../shared/agent-session-resume';
import { UPDATE_RECOVERY_PATH, isUpdateRecovery, isUpdateRecoveryAction, type UpdateRecovery, type UpdateRecoveryAction } from '../../shared/annex-update-recovery';
import { OPERATION_REFUSAL_HEADER } from '../../shared/operation-receipt';
import { freshSavedPairing } from './annex-pairing-incarnation';
import { AnnexOperationClient } from './annex-operation-client';
import { DESKTOP_CLIENT_APPROVAL_FEATURES, APPROVAL_FEATURES_HEADER } from '../../shared/approval-features';
import { isAgentRuntimeInfo, isRuntimeSwitchResult, type AgentRuntimeInfo, type AgentRuntimeSwitchResult, type RuntimeMode } from '../../shared/agent-runtime-switch';
import { isValidRemoteWorktreeId } from '../../shared/remote-worktree';
import { flushPeerObservations } from './annex-peer-store';
import { DESKTOP_REMOTE_COMMANDS } from '../../shared/desktop-mobile-commands';
import type { RemoteMarketplaceCatalog, RemoteMarketplaceIntent, RemoteMarketplaceOperation } from '../../shared/annex-marketplace';
import { isRemoteNotificationSnapshot, type RemoteNotificationSnapshot } from '../../shared/remote-notification-settings';
import { isManagedLibraryQuery, isManagedLibraryPage, MANAGED_LIBRARY_LIMITS, type ManagedLibraryQuery, type ManagedLibraryPage } from '../../shared/remote-managed-library';
import { isAgentAppDefaultsSnapshot, AGENT_APP_DEFAULTS_LIMITS, type AgentAppDefaultsSnapshot } from '../../shared/remote-agent-app-defaults';
import { isOtherAppPreferences, OTHER_APP_PREFERENCES_LIMITS, type OtherAppPreferences } from '../../shared/remote-other-app-preferences';
import { parseRemoteAppSettings, type RemoteAppSettings, type RemoteAppSettingsPatch } from '../../shared/remote-app-settings';
import { isHostAvailability, type HostAvailability, type HostAvailabilityChange, type HostAvailabilityResult } from '../../shared/host-availability';
import { receiveRemoteReorder, retireRemoteReorders } from './remote-reorder-commands';
import { receiveRemoteShellReply, retireRemoteShellRequests } from './remote-shell-commands';
import { SNAPSHOT_VERSIONS, acceptsSnapshotVersion, snapshotVersionProblem } from '../../shared/annex-snapshot-protocol';
import type { RemoteActionsCatalog, RemoteActionHistory, RemoteActionIntent, RemoteActionReceipt, RemoteActionAdmission } from '../../shared/remote-actions';
import type { HelperSettingsAdmission, HelperSettingsIntent, HelperSettingsReceipt, RemoteHelperSettings } from '../../shared/remote-helper-settings';
import { isSoundPackImportAdmission, isSoundPackImportCapabilities, isSoundPackImportCatalog, isSoundPackImportReceipt, type SoundPackImportInput, type SoundPackImportCommit } from '../../shared/remote-sound-pack-import';
import { ANNEX_CLIENT_HEADER, ANNEX_SERVER_HEADER, parseAnnexClientHeader, serializeAnnexClientHeader } from '../../shared/annex-client-info';
import { localAnnexClientInfo } from './annex-client-info';
import { readRemoteChatMedia, uploadRemoteChatFile, uploadRemoteChatImage } from './annex-chat-images';
import { importRemoteChatImage, previewRemoteChatFile, resolveRemoteChatLink, retryRemoteChatHandshake, statRemoteChatPaths } from './annex-chat-files';
import { readRemoteRunTranscript, readRemoteRunTranscriptFrom, readRemoteRunTranscriptInfo, readRemoteRunTranscriptPage } from './annex-run-transcript-client';
import {
  GRANT_TOOLS_PATH,
  REMOVE_DISPOSED_MANY_PATH,
  agentBackupPath,
  agentBackupRestorePath,
  agentDeleteHelpersPreviewPath,
  agentDisposeChecksPath,
  agentGrantsPath,
  agentGrantsResetPath,
  agentHelperAccessPath,
  agentHelpersPath,
  agentRemoveDisposedPath,
  agentSessionNamePath,
  agentTurnOffOrchestrationPath,
  isValidFriendlySessionName,
  isValidHelperProvider,
  isValidParityId,
  isValidParitySessionId,
} from '../../shared/remote-agent-parity';
import type { DeleteResult, DurableAgentConfig, HelperCascadeResult, HelperDeleteChoice, HelperDisposeChecks, HelperInProject, RemoveDisposedManyResult } from '../../shared/types';
import { hasForbiddenAnnexDeviceNameChars, MAX_ANNEX_DEVICE_NAME_LENGTH } from '../../shared/annex-device-name';
import {
  APP_DEFAULT_ACCESS_PATH,
  APP_EXPERIMENTAL_SETTINGS_PATH,
  APP_FEEDBACK_CONNECT_PATH,
  APP_FEEDBACK_DISCONNECT_PATH,
  APP_FEEDBACK_HELD_CLEAR_PATH,
  APP_FEEDBACK_HELD_RELEASE_PATH,
  APP_FEEDBACK_STATUS_PATH,
  APP_HEADLESS_SETTINGS_PATH,
  APP_LOGGING_NAMESPACES_PATH,
  APP_LOGGING_SETTINGS_PATH,
  APP_ORCHESTRATION_SETTINGS_PATH,
  APP_ORCHESTRATORS_HOOK_SERVER_PATH,
  APP_ORCHESTRATORS_PATH,
  APP_SESSION_SETTINGS_PATH,
  APP_SOUND_PACKS_PATH,
  APP_THEME_PATH,
  APP_UPDATE_STATUS_PATH,
  appSoundPackDeletePath,
  appUsageSummaryPath,
  isValidAppParityRevision,
  isValidFeedbackHeldToken,
  isValidFeedbackInvitation,
  isValidSoundPackId,
  type RemoteDefaultAccessRequest,
  type RemoteDefaultAccessResponse,
  type RemoteDeleteSoundPackResponse,
  type RemoteExperimentalSettingsResponse,
  type RemoteHeadlessSettingsPatch,
  type RemoteHeadlessSettingsResponse,
  type RemoteLoggingNamespacesResponse,
  type RemoteLoggingSettingsPatch,
  type RemoteLoggingSettingsResponse,
  type RemoteOrchestrationSettingsPatch,
  type RemoteOrchestrationSettingsResponse,
  type RemoteOrchestratorHookServerRequest,
  type RemoteOrchestratorSettingsPatch,
  type RemoteOrchestratorSettingsResponse,
  type RemoteSessionSettingsPatch,
  type RemoteSessionSettingsResponse,
  type RemoteSoundPacksResponse,
  type RemoteThemeResponse,
  type RemoteThemeSaveRequest,
  type RemoteUpdateStatusResponse,
} from '../../shared/remote-app-parity';
import type {
  FeedbackConnectResult,
  FeedbackDisconnectResult,
  FeedbackHeldClearResult,
  FeedbackHeldReleaseResult,
  FeedbackStatus,
} from '../../shared/feedback-types';
import {
  isManagedPartKind,
  isValidManagedCliId,
  isValidManagedPartId,
  MANAGED_PARTS_MAX_LIMIT,
  MANAGED_PROJECT_TEMPLATES_PATH,
  managedModelEffortsPath,
  managedPartConsumersPath,
  managedPartPath,
  managedPartsListPath,
  managedPersonaCopiesPath,
  managedPreviewConvertPath,
  managedPreviewDraftPath,
  managedPreviewPath,
  managedPreviewUnmanagePath,
  managedProjectGitExcludesPath,
  managedProjectPartsPath,
  type RemoteManagedConsumersResponse,
  type RemoteManagedConvertPreviewResponse,
  type RemoteManagedDraftPreviewInput,
  type RemoteManagedModelEffortsResponse,
  type RemoteManagedPartResponse,
  type RemoteManagedPartSummary,
  type RemoteManagedPartsListResponse,
  type RemoteManagedPersonaCopiesResponse,
  type RemoteManagedPlainPreviewResponse,
  type RemoteManagedPreviewResponse,
  type RemoteManagedProjectGitExcludesResponse,
  type RemoteManagedProjectPartsResponse,
  type RemoteManagedProjectTemplatesResponse,
  type RemoteManagedSetupInput,
} from '../../shared/remote-managed-reads';
import {
  MANAGED_WRITES_LIMITS,
  type RemoteAddProjectPartInput,
  type RemoteAddProjectTemplateInput,
  type RemoteApplyManagedSettingsInput,
  type RemoteConvertManagedAgentInput,
  type RemoteCreateManagedAgentInput,
  type RemoteCreateManagedPartInput,
  type RemoteCreatedManagedAgent,
  type RemoteDeleteManagedPartInput,
  type RemoteForkManagedPartInput,
  type RemoteKeepProjectPartInput,
  type RemoteKeepProjectTemplateInput,
  type RemoteProjectTemplateReview,
  type RemoteRemovePersonaCopiesInput,
  type RemoteRestorePartRevisionInput,
  type RemoteReviewProjectPartInput,
  type RemoteReviewProjectTemplateInput,
  type RemoteSetClubhouseFeaturesInput,
  type RemoteTemplateFromAgentInput,
  type RemoteUnmanageAgentInput,
  type RemoteUpdateManagedPartInput,
  type RemoteUpdateProjectPartInput,
  type RemoteUpdateProjectTemplateInput,
  type RemoteUpdateProjectTemplateResponse,
} from '../../shared/remote-managed-writes';
import {
  addRemoteProjectPart,
  addRemoteProjectTemplate,
  applyRemoteManagedSettings,
  convertRemoteAgentToManaged,
  createRemoteManagedAgent,
  createRemoteManagedPart,
  createRemoteTemplateFromAgent,
  deleteRemoteManagedPart,
  deleteRemoteManagedTemplate,
  forkRemoteManagedPart,
  keepRemoteProjectPart,
  keepRemoteProjectTemplate,
  removeRemotePersonaCopies,
  restoreRemotePartRevision,
  reviewRemoteProjectPart,
  reviewRemoteProjectTemplate,
  setRemoteClubhouseFeatures,
  unmanageRemoteAgent,
  updateRemoteManagedPart,
  updateRemoteProjectPart,
  updateRemoteProjectTemplate,
  type ManagedWritesTransport,
} from './annex-managed-writes-client';
import type { ManagedAgentSetup, ManagedPersonaCopiesRemoval, ManagedTemplate, ProjectPartReview } from '../../shared/managed-agents-types';
import type { ManagedPartKind } from '../../shared/managed-agents-types';
import {
  GROUP_PARITY_CREATE_HOSTS_PATH,
  GROUP_PARITY_CREATE_ON_HOST_PATH,
  GROUP_PARITY_INJECT_MESSAGE_PATH,
  GROUP_PARITY_MAX_LIST_LIMIT,
  GROUP_PARITY_MAX_MESSAGE_BYTES,
  GROUP_PARITY_PREVIEW_AUTO_JOIN_PATH,
  GROUP_PARITY_SCOPE_OPTIONS_PATH,
  groupParityAddMemberPath,
  groupParityAutoJoinOfferPath,
  groupParityAutomaticMembershipPath,
  groupParityConfirmUnlinkedMembersPath,
  groupParityCoveragePath,
  groupParityDismissRefusalsPath,
  groupParityEstimateTrimPath,
  groupParityExcludeMemberPath,
  groupParityHostViewPath,
  groupParityListPath,
  groupParityMembersPath,
  groupParityOperationsPath,
  groupParityOwnGrantsPath,
  groupParityRetentionPath,
  groupParityRosterPath,
  isGroupParityOwnGrant,
  isGroupParityOwnGrantMode,
  isRemoteGroupCreateHostsResponse,
  isRemoteGroupCreateOnHostResponse,
  isRemoteGroupMembersResponse,
  isValidGroupAutomaticMembershipInput,
  isValidGroupConfirmLeavingInput,
  isValidGroupCreateHostTarget,
  isValidGroupCreateName,
  isValidGroupCreateOptionsInput,
  isValidGroupCreateRequestId,
  isValidGroupMemberAddress,
  isValidGroupMembershipOptionsInput,
  isValidGroupParityId,
  isValidGroupScopeInput,
  type GroupParityOwnGrant,
  type GroupParityOwnGrantMode,
  type RemoteGroupAnswerAutoJoinOfferResponse,
  type RemoteGroupCoverageResponse,
  type RemoteGroupCreateHostsResponse,
  type RemoteGroupCreateOnHostResponse,
  type RemoteGroupDismissRefusalsResponse,
  type RemoteGroupEstimateTrimResponse,
  type RemoteGroupHostViewResponse,
  type RemoteGroupInjectMessageResponse,
  type RemoteGroupListResponse,
  type RemoteGroupMembersResponse,
  type RemoteGroupOperationsResponse,
  type RemoteGroupPreviewAutoJoinResponse,
  type RemoteGroupRetentionConfigResponse,
  type RemoteGroupRosterResponse,
  type RemoteGroupSaveRetentionResponse,
  type RemoteGroupScopeOptionsResponse,
  type RemoteGroupSetOwnGrantResponse,
} from '../../shared/remote-group-parity';
import type { GroupProjectCreateOptions, GroupProjectMembershipOptions } from '../../shared/group-project-types';
import {
  GOOBERS_PARITY_CONNECT_PATH,
  GOOBERS_PARITY_DAEMON_START_PATH,
  GOOBERS_PARITY_DAEMON_STOP_PATH,
  GOOBERS_PARITY_DISCONNECT_PATH,
  GOOBERS_PARITY_STATE_PATH,
  GOOBERS_PARITY_VALIDATE_ROOT_PATH,
  goobersParityRunsPath,
  isRemoteGoobersDaemonStartResponse,
  isRemoteGoobersDaemonStopResponse,
  isRemoteGoobersDisconnectResponse,
  isRemoteGoobersListRunsResponse,
  isRemoteGoobersStateResponse,
  isRemoteGoobersValidateRootResponse,
  isValidGoobersRootPathInput,
  isValidGoobersRunListQuery,
  type RemoteGoobersConnectResponse,
  type RemoteGoobersDaemonStartResponse,
  type RemoteGoobersDaemonStopResponse,
  type RemoteGoobersDisconnectResponse,
  type RemoteGoobersListRunsResponse,
  type RemoteGoobersStateResponse,
  type RemoteGoobersValidateRootResponse,
} from '../../shared/remote-goobers-parity';
import type { RunListQuery } from '../../shared/goobers-types';
import { USAGE_SUMMARY_DAYS, type UsageSummary, type UsageSummaryDays, type UsageSummaryOptions } from '../../shared/usage-summary';
import type { HelperAccessResolution, OrchestrationOffChoice, TurnOffOrchestrationResult } from '../../shared/orchestration-policy';
import type { AgentGrantsView, GrantChange, GrantToolMap } from '../../shared/agent-grant-changes';
import { readRemoteDurableConfig, updateRemoteDurableConfig } from './annex-durable-config-client';
import { readRemoteCliConfigScopes } from './annex-agent-reads-client';
import {
  deleteRemoteSkill,
  readRemoteMcpServers,
  readRemoteProjectConfigBreakdown,
  removeRemotePluginInjectionItem,
} from './annex-agent-config-parity-client';
import {
  deleteRemoteSourceAgentTemplate,
  deleteRemoteSourceSkill,
  readRemotePluginManagedParts,
  setRemotePluginManagedParts,
  updateRemotePluginAgentDefaults,
  writeRemoteSourceAgentTemplate,
  writeRemoteSourceSkill,
} from './annex-plugin-agent-config-client';
import {
  checkRemoteDispatcherBehavior,
  completeRemoteDispatcherSetup,
  followRemoteDispatcherLeadAgain,
  listRemoteConnectableAgents,
  queueRemoteMessageForLead,
  readRemoteAgentCard,
  readRemoteDispatcherLead,
  readRemoteDispatcherTeaching,
  saveRemoteAgentCard,
  setRemoteDispatcherLead,
  setRemoteDispatcherSetupStatus,
  takeBackRemoteDispatcherFromLead,
  tryRemoteDispatcherPersonality,
} from './annex-dispatcher-parity-client';
import type { AgentCardFields } from '../../shared/dispatcher-agent-card';
import type { DispatcherBehavior } from '../../shared/dispatcher-behavior';
import type { DispatcherSetupInput, DispatcherSetupStatus, TryItOutRequest } from '../../shared/dispatcher-setup';
import {
  copyRemoteLegacyDefaultsIntoAgent,
  describeRemoteLegacyDefaults,
  importRemoteLegacyDefaults,
  previewRemoteLegacyDefaultsCopy,
  previewRemoteLegacyDefaultsCopyNew,
  previewRemoteLegacyDefaultsImport,
} from './annex-legacy-defaults-client';
import {
  CONNECTIONS_PARITY_LIMITS,
  isNavigableCanvasTargetKind,
  isValidAddCardConnection,
  isValidBindCause,
  isValidBindTarget,
  isValidConnectionAddress,
  isValidConnectionId,
  isValidConnectionSourceKind,
  isValidInstructionsMap,
  isValidRemoteSourceKind,
  isValidSafeProjectId,
  isValidSaveGuidanceRequest,
  isValidToolNameList,
  isValidUnbindCause,
  remoteAddCardConnectionPath,
  remoteAgentTargetPath,
  remoteBindingsPath,
  remoteBindWirePath,
  remoteCanvasNavigationPath,
  remoteCanvasTargetsPath,
  remoteCardTargetsPath,
  remoteConnectionGuidancePath,
  remoteConnectionSourcesPath,
  remoteConnectionToolCatalogPath,
  remoteDispatcherLinksPath,
  remoteMakeTwoWayPath,
  remotePreviewConnectionGuidancePath,
  remoteRemoveConnectionSourcePath,
  remoteRemoveRemoteSourcePath,
  remoteSaveConnectionGuidancePath,
  readSetDisabledToolsReply,
  remoteSetDisabledToolsPath,
  SET_TOOLS_UNKNOWN_MESSAGE,
  SetDisabledToolsError,
  type RemoteSetDisabledToolsReply,
  remoteSetInstructionsPath,
  remoteSetLocalWakePath,
  remoteSetToolsAcrossMachinesPath,
  remoteToolConnectionsPath,
  remoteUnbindWirePath,
  type RemoteAgentNavigationTarget,
  type RemoteBindTarget,
  type RemoteSourceRemovalKind,
} from '../../shared/remote-connections-parity';
import type { CanvasNavigationSnapshot, GroupProjectNavigationIndex } from '../../shared/canvas-index-types';
import type { NavigableCanvasTargetKind } from '../../shared/canvas-persistence';
import type { ConnectionGuidanceSnapshot, SaveConnectionGuidance } from '../../shared/connection-guidance';
import type { AddCardConnection, ConnectionPickerDirectory } from '../../shared/connection-picker';
import type { AgentConnectionSources, ConnectionSourceKind, RemoveConnectionSourceResult } from '../../shared/connection-sources';
import type { McpBindCause, McpBindResult, McpUnbindCause, McpUnbindResult } from '../../shared/mcp-unbind';
import type { DispatcherLink } from '../../shared/types';
import type { McpBinding } from './clubhouse-mcp';
import type { ConnectionToolCatalog } from './clubhouse-mcp/types';
import type { PluginAgentDefaultsParts } from '../../shared/plugin-agent-defaults';
import type { PluginManagedPartsUpdate } from './plugin-parts';
import type { RemoteDurableConfigPatch } from '../../shared/remote-durable-config';
import { isSelectedDispatcherDetails, isSelectedDispatcherPage, isSelectedDispatcherPageQuery, type SelectedDispatcherDetails, type SelectedDispatcherPageQuery } from '../../shared/selected-dispatcher-details';
import { isRemoteCanvasBoardPage, REMOTE_CANVAS_BOARD_SOURCE } from '../../shared/remote-canvas-board-page';
import { isRemoteDetailsQuery, type RemoteDetailsQuery } from '../../shared/remote-details-query';
import { isRemoteAgentSettings, REMOTE_SETTINGS_MAX_BYTES, type RemoteAgentSettings } from '../../shared/remote-agent-settings';
import { isRemoteAgentDetails, REMOTE_DETAILS_MAX_BYTES, type RemoteAgentDetails } from '../../shared/remote-agent-details';
import { isRemoteAgentChanges, isRemoteChangesQuery, REMOTE_CHANGES_MAX_BYTES, type RemoteAgentChanges } from '../../shared/remote-agent-changes';
/**
 * Annex V2 Client — Service Discovery & Connection (#862)
 *
 * Bonjour browser for `_clubhouse-annex._tcp` services, filtered against the
 * peer list. Manages per-satellite state machines and mTLS WebSocket connections.
 * Stores snapshots per satellite and forwards events to the renderer via IPC.
 */
import * as https from 'https';
import type { PermissionResolveOutcome } from '../../shared/permission-types';
import { applyFetchedIcons, fetchLeftOutIcons, newRemoteIconState, type IconFetchResult, type IconKind, type RemoteIconState } from './remote-icon-fetch';
import { ICON_SERVED_MAX_BYTES } from '../../shared/icon-limits';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import * as http from 'http';
import * as net from 'net';
import * as tls from 'tls';
import type Bonjour from 'bonjour-service';
import type { Browser, Service as RemoteService } from 'bonjour-service';
import { createBonjour } from './annex-mdns';
import { annexNetworkProfile } from './annex-network-profile';
import * as networkChannel from './annex-network-channel';
import * as annexControl from './annex-control';
import { annexLinkHealth, annexLinkId, annexTransport, type AnnexLiveLink } from './annex-link-status';
import { peerRoutes, selectRequestRoute } from './annex-routes';
import * as membership from './annex-network-membership';
import {
  formatAddress, parseTypedHost, rankAddresses, reachCandidates, rememberHost, routeCollision, savedLoopbackRoutes,
  type ReachAddress, type RouteCollision,
} from './annex-reach';
import { WebSocket } from 'ws';
import * as annexIdentity from './annex-identity';
import * as annexTls from './annex-tls';
import * as annexPeers from './annex-peers';
import * as annexSettings from './annex-settings';
import * as headlessTerminal from './pty-headless-terminal';
import { appLog } from './log-service';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { IPC } from '../../shared/ipc-channels';
import { CONTROLLER_CHAT_PATH, CONTROLLER_CHAT_MAX_BYTES, type ControllerChatQuery, type ControllerChatPage, type ControllerChatSessions, type ControllerReadResult } from '../../shared/controller-chat';
import type { DigestSince } from '../../shared/group-project-types';
import { encodeDigestSince } from '../../shared/digest-since';
import { normalizeCertFingerprint, parsePairingUrl } from './annex-pairing-url';
import { devicesChanged, onDevicesChanged, onDevicePresenceChanged } from './annex-device-signal';
import {
  annexProblemText,
  classifyConnectionError,
  classifyRefusal,
  describeAnnexProblem,
  isAnnexLoopback,
  type AnnexProblem,
  type AnnexProblemCode,
} from '../../shared/annex-problems';
import { ANNEX_BUFFER_HEADERS, windowsPtyForHost } from '../../shared/annex-pty';
import { unseenPtySuffix } from '../../shared/pty-seq';
import type { WindowsPtyInfo } from '../../shared/windows-pty';
import { ATTR, TELEMETRY_LEVELS, type TelemetryLevel } from '../../shared/telemetry/attributes';
import {
  TELEMETRY_FILTER_PRESETS,
  type BackfillOffer,
  type BackfillRange,
  type BackfillStatus,
  type TelemetryConfirmation,
  type TelemetryDestinationKind,
} from '../../shared/telemetry/settings-types';
import {
  isValidBackfillRange,
  isValidTelemetryDestinationKind,
  MAX_AZURE_CONNECTION_STRING_BYTES,
  MAX_OTLP_ENDPOINT_BYTES,
  MAX_OTLP_HEADER_NAME_BYTES,
  MAX_OTLP_HEADER_VALUE_BYTES,
  MAX_OTLP_HEADERS,
  MAX_TELEMETRY_ACK_HOST_BYTES,
  TELEMETRY_CLEAR_AZURE_PATH,
  TELEMETRY_CLEAR_OTLP_PATH,
  TELEMETRY_SAVE_AZURE_PATH,
  TELEMETRY_SAVE_OTLP_PATH,
  TELEMETRY_STATUS_PATH,
  telemetryBackfillCancelPath,
  telemetryBackfillDismissPath,
  telemetryBackfillOfferPath,
  telemetryBackfillStartPath,
  telemetryBackfillStatusPath,
  type RemoteBackfillStartResponse,
  type RemoteTelemetryActionResult,
  type RemoteTelemetryDestinationStatus,
  type RemoteTelemetryEnableResult,
  type RemoteTelemetryOtlpConfigInput,
  type RemoteTelemetrySaveAcknowledgements,
  type RemoteTelemetryStatus,
} from '../../shared/remote-telemetry-parity';
import { currentTraceparent, tel } from '../telemetry/facade';
import {
  connectAuthMode,
  connectFailed,
  connectStarted,
  connectSucceeded,
  resetConnectLoop,
  disconnectReasonFor,
  connectErrorFor,
  pairFlow,
  pairResultFor,
  recordDisconnect,
  recordDiscover,
  recordHeartbeatRtt,
  recordReconnectScheduled,
} from '../telemetry/annex-telemetry';
import { ANNEX_FILE_LIMITS, type RemoteFileRequest, type RemoteFileResults } from '../../shared/annex-files';
import { RemoteRelationshipClient } from './remote-relationships-client';
import { HandoffPolicyClient } from './remote-handoff-policy-client';
import type { HandoffPolicyChange, HandoffPolicyIntent } from '../../shared/remote-handoff-policy';
import type { RelationshipAction, RelationshipAdmission, RelationshipSelection } from '../../shared/remote-relationships';
import { AGENT_HELPER_TEMPLATE_LIMITS, isAgentHelperTemplateView, isAgentHelperTemplateAdmission, isAgentHelperTemplateReceipt, sameAgentHelperTemplateTarget, type AgentHelperTemplateTarget, type AgentHelperTemplateChange, type AgentHelperTemplateAdmission } from '../../shared/remote-agent-helper-template';
import { HOST_OPERATION_LIMITS } from '../../shared/remote-host-operation';
import { HANDOFF_ARTIFACT_LIMITS, HANDOFF_ARTIFACT_ROUTES } from '../../shared/handoff-artifacts';
import { HandoffArtifactError } from './handoff-artifact-errors';
import { AGENT_ICON_ERROR_PREFIX, isAgentIconAdmission, isAgentIconReceipt, isAgentIconView, sameAgentIconTarget, type AgentIconChange, type AgentIconTarget } from '../../shared/remote-agent-icon';
import { FOLDER_SETTING_ERROR_PREFIX, isFolderSettingAdmission, isFolderSettingReceipt, isFolderSettingsView, FOLDER_SETTING_LIMITS, sameFolderSettingTarget, type FolderSettingChange, type FolderSettingTarget } from '../../shared/remote-folder-setting';
import { ANNEX_STREAM_SCOPE_FRAME, isAnnexStreamScope } from '../../shared/annex-stream-scope';
import { TerminalDropClient, type LocalTerminalDropIntent } from './terminal-file-drop-client';
import type { LocalTerminalDropOperation, TerminalDropManifest } from '../../shared/terminal-file-drop';
import { RemoteFileWatchClient, readWatchResponse } from './remote-file-watch-client';
import { GROUP_BOARD_ERROR_PREFIX, GROUP_BOARD_LIMITS, isGroupBoardAdmission, isGroupBoardChange, isGroupBoardReceipt, isGroupBoardTarget, isGroupBoardView, sameGroupBoardTarget,
  type GroupBoardAdmission, type GroupBoardReceipt, type GroupBoardTarget, type LocalGroupBoardChange, type LocalGroupBoardView } from '../../shared/remote-group-board';
import { GROUP_SCOPE_APPLY_PREFIX as SCOPE_APPLY_PREFIX, GROUP_SCOPE_APPLY_LIMITS as SCOPE_APPLY_LIMITS, isGroupScopeApplyView, isGroupScopeApplyChange, isGroupScopeApplyAdmission, isGroupScopeApplyReceipt, type LocalGroupScopeApplyView, type LocalGroupScopeApplyChange, type GroupScopeApplyAdmission, type GroupScopeApplyReceipt, type GroupScopeApplySummary } from '../../shared/remote-group-scope-apply';
import { GROUP_SCOPE_ERROR_PREFIX, GROUP_SCOPE_LIMITS, encodeGroupScopeQuery, isGroupScopePreview, isGroupScopeTarget, isGroupScopeValue,
  type GroupScopePreview, type GroupScopeTarget } from '../../shared/remote-group-scope';
import type { GroupProjectScope } from '../../shared/group-project-types';
import { AGENT_INSTRUCTIONS_ERROR_PREFIX, AGENT_INSTRUCTIONS_LIMITS, isAgentInstructionsView, isAgentInstructionsChange, isAgentInstructionsTarget,
  isAgentInstructionsAdmission, isAgentInstructionsReceipt, sameAgentInstructionsTarget,
  type AgentInstructionsTarget, type LocalAgentInstructionsChange, type LocalAgentInstructionsView } from '../../shared/remote-agent-instructions';
import { AGENT_PROVIDER_MCP_ERROR_PREFIX, AGENT_PROVIDER_MCP_LIMITS, isAgentProviderMcpView, isAgentProviderMcpChange, isAgentProviderMcpChangeShape, providerMcpMessageFits, isAgentProviderMcpTarget, isAgentProviderMcpAdmission, isAgentProviderMcpReceipt, sameAgentProviderMcpTarget, type AgentProviderMcpTarget, type LocalAgentProviderMcpChange, type LocalAgentProviderMcpView } from '../../shared/remote-agent-provider-mcp';
import { AGENT_PERMISSIONS_ERROR_PREFIX, AGENT_PERMISSIONS_LIMITS, isAgentPermissionsView, isAgentPermissionsChange, isAgentPermissionsChangeShape, permissionsMessageFits, isAgentPermissionsTarget, isAgentPermissionsAdmission, isAgentPermissionsReceipt, sameAgentPermissionsTarget, type AgentPermissionsTarget, type LocalAgentPermissionsChange, type LocalAgentPermissionsView } from '../../shared/remote-agent-permissions';
import { AGENT_PROVIDER_SKILLS_ERROR_PREFIX, AGENT_PROVIDER_SKILLS_LIMITS, isAgentProviderSkillsAgent, isAgentProviderSkillsInventory,
  isAgentProviderSkillsView, isAgentProviderSkillsChange, isAgentProviderSkillsTarget, isAgentProviderSkillsAdmission, isAgentProviderSkillsReceipt, sameAgentProviderSkillsTarget,
  type AgentProviderSkillsAgent, type AgentProviderSkillsTarget, type LocalAgentProviderSkillsChange, type LocalAgentProviderSkillsView } from '../../shared/remote-agent-provider-skills';
import type { RemoteFileWatchUpdate } from '../../shared/remote-file-watch';
import { RemoteDeletePatchClient } from './remote-delete-patch-client';
import { DELETE_PATCH_RESPONSE_BYTES } from '../../shared/delete-patch-wire';
import { savedPairingIncarnation } from './annex-pairing-incarnation';

/**
 * When each machine's connection was last confirmed alive: its open and every
 * heartbeat pong (#3349). Kept in memory; written to the peer once, when the
 * connection drops, so a heartbeat costs no disk write.
 */
const lastConfirmed = new Map<string, number>();

/** The last time the connection to `machine` was confirmed alive in this app run (ISO), if any. */
export function lastConfirmedConnectivity(machine: string): string | undefined {
  const at = lastConfirmed.get(machine.toLowerCase());
  return at === undefined ? undefined : new Date(at).toISOString();
}

function confirmConnectivity(sat: SatelliteConnectionInternal): void {
  lastConfirmed.set(sat.fingerprint.toLowerCase(), Date.now());
}

/** Telemetry: when the last heartbeat ping was sent, per satellite connection. */
const pingSentAt = new WeakMap<object, number>();

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SatelliteState = 'disconnected' | 'discovering' | 'connecting' | 'connected';

export interface SatelliteConnection {
  id: string; // fingerprint of the satellite
  alias: string;
  icon: string;
  color: string;
  fingerprint: string;
  state: SatelliteState;
  host: string;
  mainPort: number;
  pairingPort: number;
  snapshot: SatelliteSnapshot | null;
  /** Minted only by an accepted snapshot on the current owned pinned stream; never restored from cache. */
  snapshotReceipt?: string;
  /** Existing main-process connection epoch; no role data is retained here. */
  connectionGeneration?: number;
  /** Epoch ms when `snapshot` was last received from the host (#3961); absent when that is not known. */
  snapshotAt?: number;
  lastError: string | null;
  /** This connection's satellite said it can't build a snapshot yet, and is retrying. `snapshot` is from before, if there is one. */
  snapshotUnavailable?: boolean;
  /** Refused as not (or no longer) paired: pair again to connect. */
  needsPairing?: boolean;
  /** Why the last attempt failed, and what to do. `lastError` is the same as one line. */
  problem?: AnnexProblem;
}

export interface SatelliteSnapshot {
  sessionPaused?: boolean;
  grantRequests?: import('../../shared/mobile-control').MobileGrantRequest[];
  pendingGrantRequests?: import('../../shared/grant-requests').DesktopPendingGrantRequest[];
  /** The machine this snapshot is from (#3063). */
  machine?: { fingerprint: string; name: string };
  dispatcher?: unknown;
  projects: unknown[];
  agents: Record<string, unknown[]>;
  quickAgents: Record<string, unknown[]>;
  theme: unknown;
  orchestrators: unknown;
  pendingPermissions: unknown[];
  lastSeq: number;
  plugins?: unknown[];
  protocolVersion?: number;
  snapshotVersions?: { min: number; max: number };
  groupProjects?: unknown[];
  groupProjectActions?: import('../../shared/actions/view').RemoteGroupAction[];
  bulletinDigests?: Record<string, unknown[]>;
  groupProjectMembers?: Record<string, Array<{ agentId: string; agentName: string; status: string; runtimeStatus?: import('../../shared/group-project-roster').RosterStatus; lastSeen?: string }>>;
  /** Unvalidated; read through `windowsPtyForHost`. */
  ptyHost?: unknown;
  canvasState?: Record<string, unknown>;
  appCanvasState?: unknown;
  /** The satellite left these out for size. A field here is unknown, not empty. */
  snapshotTruncated?: { omitted?: string[] };
}

// ---------------------------------------------------------------------------
// Internal state
// ---------------------------------------------------------------------------

let bonjourBrowser: Browser | null = null;
let bonjourInstance: InstanceType<typeof Bonjour> | null = null;
const satellites = new Map<string, SatelliteConnectionInternal>();
let controllerReadsRunning = false;
const pausedControllerReads = new Set<string>();
interface ControllerReadLease {
  fingerprint: string;
  trust: string | undefined;
  revision: number;
  controller: AbortController;
}
const controllerReads = new Set<ControllerReadLease>();
export interface ControllerReadObservation {
  ready: boolean;
  revision: number;
}
const controllerReadObservations = new Map<string, { identity: string; revision: number }>();
let nextControllerReadRevision = 0;

function controllerReadTrust(fingerprint: string): string | undefined {
  const peer = annexPeers.getPeer(fingerprint);
  return peer ? JSON.stringify([annexPeers.trustOf(peer), peer.kind]) : undefined;
}

function reverseControllerReadReady(fingerprint: string): boolean {
  const settings = annexSettings.getSettings();
  const peer = annexPeers.getPeer(fingerprint);
  const sat = satelliteFor(fingerprint);
  return controllerReadsRunning && settings.enableClient && annexSettings.networkEnabled(settings)
    && !pausedControllerReads.has(fingerprint) && !sat?.halt && !sat?.needsPairing
    && peer?.role === 'member' && peer.kind === 'desktop' && !peer.networkPending
    && !!peer.tlsCertificateFingerprint && !annexPeers.peerNeedsPairing(peer)
    && annexControl.getLinkReadiness(fingerprint).acceptedHere;
}

function controllerReadCurrent(lease: ControllerReadLease): boolean {
  if (lease.controller.signal.aborted || lease.trust !== controllerReadTrust(lease.fingerprint)) return false;
  const current = getControllerReadObservation(lease.fingerprint);
  return current.ready && current.revision === lease.revision;
}

/** Desktop-local observation: never dials, sends a request or grants authority. */
export function getControllerReadObservation(fingerprint: string): ControllerReadObservation {
  const key = fingerprint.toLowerCase();
  const ready = reverseControllerReadReady(key);
  const identity = JSON.stringify([ready, controllerReadTrust(key), annexControl.getAcceptedLinkEpoch(key)]);
  let observed = controllerReadObservations.get(key);
  if (!observed || observed.identity !== identity) {
    observed = { identity, revision: ++nextControllerReadRevision };
    controllerReadObservations.set(key, observed);
  }
  return { ready, revision: observed.revision };
}

export function abortControllerReads(fingerprint?: string): void {
  abortSatelliteRequests(fingerprint, true);
  const retired = new Set<string>();
  for (const lease of controllerReads) {
    if ((!fingerprint || lease.fingerprint === fingerprint.toLowerCase()) && !lease.controller.signal.aborted) {
      retired.add(lease.fingerprint);
      lease.controller.abort();
    }
  }
  for (const key of controllerReadObservations.keys()) {
    if (!fingerprint || key === fingerprint.toLowerCase()) getControllerReadObservation(key);
  }
  for (const key of retired) {
    getControllerReadObservation(key);
    controllerReadObservations.get(key)!.revision = ++nextControllerReadRevision;
  }
  reconcileSatelliteStreams();
}

interface SatelliteRequestLease {
  updateRecovery?: { host: string; port: number };
  fingerprint: string;
  via: 'direct' | 'reverse';
  trust: string | undefined;
  linkEpoch: number;
  satellite: SatelliteConnectionInternal | undefined;
  connectionEpoch: number;
  controller: AbortController;
}
type SatelliteStream =
  | { via: 'direct'; ws: WebSocket | null; snapshotAccepted: boolean }
  | { via: 'reverse'; trust: string | undefined; linkEpoch: number; snapshotAccepted: boolean; subscription?: annexControl.ControlSubscription };

const privateStreamScopes = new WeakMap<SatelliteStream, string>();
const privateScopeRetireListeners = new WeakMap<SatelliteStream, Set<() => void>>();
function retirePrivateScope(stream: SatelliteStream) {
  privateStreamScopes.delete(stream);
  const listeners = privateScopeRetireListeners.get(stream); privateScopeRetireListeners.delete(stream);
  for (const listener of listeners ?? []) { try { listener(); } catch { /* A retired recipient cannot retain other private subscriptions. */ } }
}
const satelliteRequests = new Set<SatelliteRequestLease>();
let reconcilingStreams = false;

function directSatelliteReady(fingerprint: string): boolean {
  return satelliteFor(fingerprint)?.state === 'connected';
}

function canRequestSatellite(fingerprint: string): boolean {
  return directSatelliteReady(fingerprint) || reverseControllerReadReady(fingerprint);
}

/**
 * Why a request's lease was retired (#3613): its peer's trust changed (removed,
 * re-pinned, re-paired, role or pending state) is a revocation; anything else,
 * such as the route or link going, is the transport.
 */
function leaseRetirement(lease: SatelliteRequestLease): 'authorization_revoked' | 'transport_unavailable' {
  return lease.trust !== controllerReadTrust(lease.fingerprint) ? 'authorization_revoked' : 'transport_unavailable';
}

function satelliteRequestCurrent(lease: SatelliteRequestLease): boolean {
  if (lease.controller.signal.aborted || lease.trust !== controllerReadTrust(lease.fingerprint)) return false;
  if (lease.via === 'reverse') return reverseControllerReadReady(lease.fingerprint)
    && lease.linkEpoch === annexControl.getAcceptedLinkEpoch(lease.fingerprint);
  if (!lease.satellite) return false;
  return satelliteFor(lease.fingerprint) === lease.satellite
    && (lease.updateRecovery ? updateRecoveryDirectReady(lease.satellite) && lease.satellite.host === lease.updateRecovery.host && lease.satellite.mainPort === lease.updateRecovery.port : lease.satellite?.state === 'connected')
    && (connectionEpochs.get(lease.satellite.id) ?? 0) === lease.connectionEpoch;
}

function abortSatelliteRequests(fingerprint?: string, reverseOnly = false): void {
  for (const lease of satelliteRequests) {
    if ((!fingerprint || lease.fingerprint === fingerprint.toLowerCase()) && (!reverseOnly || lease.via === 'reverse')) lease.controller.abort();
  }
}

function satelliteStreamCurrent(sat: SatelliteConnectionInternal, stream: SatelliteStream): boolean {
  if (satellites.get(sat.fingerprint) !== sat || sat.stream !== stream) return false;
  if (stream.via === 'direct') return sat.state === 'connected' && sat.ws === stream.ws;
  return sat.state !== 'connected' && sat.ws?.readyState !== WebSocket.OPEN
    && reverseControllerReadReady(sat.fingerprint) && controllerReadTrust(sat.fingerprint) === stream.trust
    && annexControl.getAcceptedLinkEpoch(sat.fingerprint) === stream.linkEpoch;
}

function retireSatelliteStream(sat: SatelliteConnectionInternal): void {
  retireRemoteShellRequests(sat.id);
  retireRemoteReorders(sat.id);
  const stream = sat.stream;
  sat.stream = undefined;
  if (!stream) return;
  retirePrivateScope(stream);
  sat.iconState = undefined;
  sat.snapshotReceipt = undefined;
  if (stream.via === 'reverse') {
    stream.subscription?.close();
    for (const key of remoteStreams.keys()) {
      if (key.startsWith(`${sat.id}:`)) headlessTerminal.dispose(`remote:${key}`);
    }
  }
  markRemoteBuffersForReseed(sat.id);
  satelliteEpochs.delete(sat.fingerprint);
}

function directSatelliteStream(sat: SatelliteConnectionInternal): SatelliteStream | undefined {
  if (sat.state !== 'connected') return undefined;
  if (sat.stream?.via !== 'direct' || sat.stream.ws !== sat.ws) {
    retireSatelliteStream(sat);
    sat.stream = { via: 'direct', ws: sat.ws, snapshotAccepted: false };
  }
  return sat.stream;
}

function reconcileSatelliteStreams(): void {
  if (reconcilingStreams) return;
  reconcilingStreams = true;
  try {
    for (const lease of satelliteRequests) if (!satelliteRequestCurrent(lease)) lease.controller.abort();
    if (!controllerReadsRunning) {
      for (const sat of satellites.values()) retireSatelliteStream(sat);
      return;
    }
    if (controllerReadsRunning) {
      for (const peer of annexPeers.listPeers()) {
        if (!satelliteFor(peer.fingerprint) && reverseControllerReadReady(peer.fingerprint)) {
          satellites.set(peer.fingerprint, newSatellite(peer, 'disconnected'));
        }
      }
    }
    for (const sat of satellites.values()) {
      if (sat.state === 'connected') { directSatelliteStream(sat); continue; }
      const old = sat.stream;
      if (old && !satelliteStreamCurrent(sat, old)) retireSatelliteStream(sat);
      if (!reverseControllerReadReady(sat.fingerprint)) {
        sat.reverseStreamAttempt = undefined;
        continue;
      }
      const trust = controllerReadTrust(sat.fingerprint);
      const linkEpoch = annexControl.getAcceptedLinkEpoch(sat.fingerprint);
      const attempt = JSON.stringify([trust, linkEpoch]);
      if (sat.stream || sat.reverseStreamAttempt === attempt || !annexControl.hasReverseLink(sat.fingerprint, 'subscribe')) continue;
      const stream: SatelliteStream = { via: 'reverse', trust, linkEpoch, snapshotAccepted: false };
      sat.reverseStreamAttempt = attempt;
      sat.stream = stream;
      try {
        const subscription = annexControl.subscribe(sat.fingerprint, {
          onFrame: (frame) => {
            if (!satelliteStreamCurrent(sat, stream)) return;
            handleSatelliteMessage(sat, frame);
          },
          onEnd: (code) => {
            if (sat.stream !== stream) return;
            retireSatelliteStream(sat);
            sat.snapshotUnavailable = true;
            appLog('core:annex-client', 'warn', 'Reverse satellite subscription ended', { meta: { fingerprint: sat.fingerprint, code } });
            broadcastSatellitesChanged();
          },
        }, SNAPSHOT_VERSIONS);
        if (satelliteStreamCurrent(sat, stream)) stream.subscription = subscription;
        else subscription.close();
      } catch (error) {
        // telemetry-exempt: locally logged; no remote error text is published to the renderer.
        retireSatelliteStream(sat);
        sat.snapshotUnavailable = true;
        appLog('core:annex-client', 'warn', 'Reverse satellite subscription failed', { meta: { fingerprint: sat.fingerprint, error: String(error) } });
      }
    }
  } finally { reconcilingStreams = false; }
  noteReachability();
}

const reachableListeners = new Set<(machine: string) => void>();
interface ReachablePeriod {
  /** Routes up now. */
  direct: boolean;
  reverse: boolean;
  /** Routes that were up at some point since the machine last became reachable. */
  seenDirect: boolean;
  seenReverse: boolean;
}
const reachableMachines = new Map<string, ReachablePeriod>();

/**
 * Tells listeners when requests to a machine become possible (#3613), and when
 * a route that dropped while the other route kept the machine reachable opens
 * again. A send the dropped route aborted is then re-driven, as a direct
 * reconnect did before. A second route opening for the first time in a
 * reachable period tells no one: the first already did, and a peer that is
 * still starting must not be caught up with twice.
 */
function noteReachability(): void {
  const now = new Map<string, ReachablePeriod>();
  const changed: string[] = [];
  for (const sat of satellites.values()) {
    if (!canRequestSatellite(sat.fingerprint)) continue;
    const machine = sat.fingerprint.toLowerCase();
    const direct = directSatelliteReady(sat.fingerprint);
    const reverse = reverseControllerReadReady(sat.fingerprint);
    const before = reachableMachines.get(machine);
    if (!before) changed.push(machine);
    else if ((direct && !before.direct && before.seenDirect) || (reverse && !before.reverse && before.seenReverse)) changed.push(machine);
    now.set(machine, {
      direct, reverse,
      seenDirect: direct || !!before?.seenDirect,
      seenReverse: reverse || !!before?.seenReverse,
    });
  }
  reachableMachines.clear();
  for (const [machine, period] of now) reachableMachines.set(machine, period);
  for (const machine of changed) {
    for (const listener of [...reachableListeners]) {
      try {
        listener(machine);
      } catch {
        // telemetry-exempt: one listener failing must not stop the others
      }
    }
  }
}

/**
 * Whether requests to `machine` can go now: over this machine's own connection,
 * or over the reverse control link it accepted from that member (#3613). The
 * target still applies its own grants; this only says whether a route exists.
 */
export function canReachMachine(machine: string): boolean {
  return canRequestSatellite(satelliteFor(machine)?.fingerprint ?? machine.toLowerCase());
}

/** Told each time requests to a machine become possible, or a route that dropped while it stayed reachable opens again, with its lowercased fingerprint (#3613). */
export function onMachineReachable(listener: (machine: string) => void): () => void {
  reachableListeners.add(listener);
  return () => { reachableListeners.delete(listener); };
}

/** Discovered but unpaired services visible on the LAN. */
export interface DiscoveredService {
  fingerprint: string;
  alias: string;
  icon: string;
  color: string;
  host: string;
  mainPort: number;
  pairingPort: number;
  publicKey: string;
}

let nextStatusConnection = 0;
const statusConnectedAt = new WeakMap<WebSocket, { connectedAt: string; epoch: number }>();

const discoveredServices = new Map<string, DiscoveredService>();

interface SatelliteConnectionInternal {
  stream?: SatelliteStream;
  reverseStreamAttempt?: string;
  snapshotUnavailable?: boolean;
  id: string;
  alias: string;
  icon: string;
  color: string;
  fingerprint: string;
  state: SatelliteState;
  host: string;
  mainPort: number;
  pairingPort: number;
  snapshot: SatelliteSnapshot | null;
  /** Minted only by an accepted snapshot on the current pinned socket; never restored from cache. */
  snapshotReceipt?: string;
  /** Epoch ms when `snapshot` was last accepted from the host; unset when no snapshot has been received this run. */
  snapshotAt?: number;
  lastError: string | null;
  /** The classified reason behind `lastError`. */
  problem?: { code: AnnexProblemCode; status?: number; port?: number } | null;
  ws: WebSocket | null;
  /** Owns deferred upgrade-refusal work even after that socket has been detached. */
  connectionAttempt?: symbol;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempt: number;
  /** Refused as not (or no longer) paired: no automatic reconnects until it's paired again. */
  needsPairing: boolean;
  /** Why automatic reconnects stopped, if they did. A mismatch may still try a newly announced address once. */
  halt?: 'pairing' | 'mismatch' | 'clock' | null;
  heartbeatInterval: ReturnType<typeof setInterval> | null;
  pongTimeout: ReturnType<typeof setTimeout> | null;
  /** What Bonjour announced for it while this machine has been running (#3058). */
  discovered?: ReachAddress | null;
  /** Which of its candidate addresses the current attempt uses. */
  candidateIndex?: number;
  /** Where the current attempt's address came from. */
  candidateSource?: ReachAddress['source'];
  /** The announced address was tried since it was last announced. */
  discoveredTried?: boolean;
  /** Addresses that showed another certificate in this round of tries. */
  mismatches?: number;
  /** Icons its snapshots left out for size and were fetched instead (#3649). */
  iconState?: RemoteIconState;
  /** Loopback addresses in this round that are this machine's own Annex port (#3608): not the satellite's doing. */
  ownListenerHits?: number;
}

/** An icon body past this is refused: the satellite serves at most ICON_SERVED_MAX_BYTES. */
const REMOTE_ICON_MAX_BYTES = ICON_SERVED_MAX_BYTES * 2;

// Heartbeat constants
const HEARTBEAT_INTERVAL_MS = 30_000;  // 30s ping
const PONG_TIMEOUT_MS = 10_000;        // 10s pong timeout → dead

// ---------------------------------------------------------------------------
// Remote PTY buffer cache
//
// The controller caches remote agent PTY data locally using headless terminals
// so that switching away from a remote agent tab and back restores the terminal
// instantly without a network round-trip to the satellite. Without this cache,
// the HTTPS buffer fetch to the satellite may fail silently (timeout, TLS issue,
// etc.), leaving the terminal blank.
// ---------------------------------------------------------------------------

/** Namespace prefix for remote buffer keys to avoid collision with local agents. */
function remoteBufferKey(satelliteId: string, agentId: string): string {
  return `remote:${satelliteId}:${agentId}`;
}

/** Track which remote agents have had their local cache seeded from the satellite. */
const seededBuffers = new Set<string>();

/** A remote agent's buffer as the renderer replays it (#2324). */
export interface RemoteBufferSnapshot {
  data: string;
  /**
   * Controller-side output seq `data` includes. Every forwarded `pty:data`
   * carries the same counter as `seq`, so the renderer can drop live chunks
   * already in the snapshot, as it does for local PTYs.
   */
  seq: number;
}

interface RemoteStreamState {
  /** Running count of UTF-16 code units received for this agent. */
  seq: number;
  /** Chunks received while a seed fetch is in flight, else null. */
  seeding: Array<{ data: string; outputSeq?: number }> | null;
  /**
   * Highest satellite output seq in the cache, once seeded from a satellite
   * that sends seqs. WebSocket and HTTPS are separate connections, so a chunk
   * the /buffer response already holds can still arrive after it; this lets
   * that chunk be dropped (#2324). Cleared on disconnect, since a restarted
   * satellite counts from zero again.
   */
  satelliteSeq?: number;
  /** Live tail received while the host captures a shell reattach screen. */
  reattaching?: { chunks: Array<{ data: string; outputSeq?: number }>; timer: ReturnType<typeof setTimeout> };
}

/**
 * Keyed like `seededBuffers`, one per cached mirror. Kept across disconnects so
 * the seq never goes backwards for a renderer holding an older snapshot;
 * dropped, with the mirror, once the session ends or the computer is gone.
 */
const remoteStreams = new Map<string, RemoteStreamState>();
const seedsInFlight = new Map<string, { epoch: number; promise: Promise<void> }>();
/** Bumped on every disconnect, so a seed that straddles one is discarded. */
const connectionEpochs = new Map<string, number>();
/**
 * Highest seq of an ended session's dropped mirror. New streams start here, so
 * an id that comes back (a shell restarted under it, a woken agent) never
 * counts backwards either.
 */
let endedSeqHighWater = 0;

function remoteStream(key: string): RemoteStreamState {
  let state = remoteStreams.get(key);
  if (!state) {
    state = { seq: endedSeqHighWater, seeding: null };
    remoteStreams.set(key, state);
  }
  return state;
}

/** xterm's `windowsPty` hint for a satellite's PTYs, from its snapshot (#2352). */
function satelliteWindowsPty(satelliteId: string): WindowsPtyInfo | undefined {
  return windowsPtyForHost(satellites.get(satelliteId)?.snapshot?.ptyHost);
}

/**
 * Cache incoming PTY data for a remote agent in a local headless terminal.
 * Called whenever a pty:data event arrives via WebSocket. `outputSeq` is the
 * satellite's seq for the chunk, when it sends one. Returns the part of the
 * chunk not already cached (empty if all of it was) and the controller-side
 * seq at its end.
 */
export function cacheRemotePtyData(
  satelliteId: string, agentId: string, data: string, outputSeq?: number,
): { data: string; seq: number } {
  const key = `${satelliteId}:${agentId}`;
  const state = remoteStream(key);
  if (state.satelliteSeq !== undefined && outputSeq !== undefined) {
    data = unseenPtySuffix(data, outputSeq, state.satelliteSeq);
    state.satelliteSeq = Math.max(state.satelliteSeq, outputSeq);
    if (!data) return { data, seq: state.seq };
  }
  state.seq += data.length;
  state.seeding?.push({ data, outputSeq });
  state.reattaching?.chunks.push({ data, outputSeq });
  const bufferKey = remoteBufferKey(satelliteId, agentId);
  // A new cache (first output, or the old one was disposed) has no history.
  if (headlessTerminal.ensure(bufferKey, { windowsPty: satelliteWindowsPty(satelliteId) })) {
    seededBuffers.delete(key);
  }
  headlessTerminal.feedData(bufferKey, data, state.seq);
  return { data, seq: state.seq };
}

/**
 * Resize the local headless terminal cache for a remote agent.
 * Should be called whenever the renderer resizes a remote agent's terminal.
 */
export function resizeRemoteBuffer(satelliteId: string, agentId: string, cols: number, rows: number): void {
  headlessTerminal.resize(remoteBufferKey(satelliteId, agentId), cols, rows);
}

/**
 * Get the locally cached buffer for a remote agent.
 * Returns the serialized terminal state from the local headless terminal.
 */
export function getLocalRemoteBuffer(satelliteId: string, agentId: string): string {
  return headlessTerminal.serialize(remoteBufferKey(satelliteId, agentId));
}

/**
 * A connection to this satellite ended: its mirrors stay, so views restore
 * while it's away, and each is seeded again once it's back.
 */
function markRemoteBuffersForReseed(satelliteId: string): void {
  for (const key of seededBuffers) {
    if (key.startsWith(`${satelliteId}:`)) {
      seededBuffers.delete(key);
    }
  }
  for (const [key, state] of remoteStreams) {
    if (key.startsWith(`${satelliteId}:`)) {
      state.satelliteSeq = undefined;
      if (state.reattaching) clearTimeout(state.reattaching.timer);
      delete state.reattaching;
    }
  }
  connectionEpochs.set(satelliteId, (connectionEpochs.get(satelliteId) ?? 0) + 1);
}

/** Drop one mirror and everything tracked for it. A seed still fetching finds its stream gone. */
function disposeMirror(key: string): void {
  const reattaching = remoteStreams.get(key)?.reattaching;
  if (reattaching) clearTimeout(reattaching.timer);
  remoteStreams.delete(key);
  seededBuffers.delete(key);
  seedsInFlight.delete(key);
  headlessTerminal.dispose(`remote:${key}`);
}

/** A session on a satellite is over: its mirror is of no more use (#4349). */
function disposeEndedMirror(satelliteId: string, agentId: string): void {
  const key = `${satelliteId}:${agentId}`;
  const state = remoteStreams.get(key);
  if (!state) return;
  endedSeqHighWater = Math.max(endedSeqHighWater, state.seq);
  disposeMirror(key);
}

/** The satellite is forgotten: drop all its mirrors and per-computer entries. */
function disposeMirrors(satelliteId: string): void {
  for (const key of [...remoteStreams.keys()]) {
    if (key.startsWith(`${satelliteId}:`)) disposeMirror(key);
  }
  connectionEpochs.delete(satelliteId);
  lastConfirmed.delete(satelliteId.toLowerCase());
}

/** `disposeMirrors` for every satellite. */
function disposeAllMirrors(): void {
  for (const key of [...remoteStreams.keys()]) disposeMirror(key);
  seededBuffers.clear();
  connectionEpochs.clear();
  lastConfirmed.clear();
}

/**
 * Drop the mirrors a new snapshot shows are over: agents the last one listed
 * and this one doesn't (removed, perhaps while disconnected), and quick agents
 * that finished. Shells aren't in snapshots; their own messages end them.
 */
function disposeMirrorsEndedBySnapshot(satelliteId: string, previous: SatelliteSnapshot | null, incoming: SatelliteSnapshot): void {
  type Row = { id?: unknown; status?: unknown };
  const rows = (byProject: Record<string, unknown[]> | undefined) => Object.values(byProject ?? {}).flat() as Row[];
  const listed = new Set([...rows(incoming.agents), ...rows(incoming.quickAgents)].map((row) => row.id));
  const ended = [
    ...[...rows(previous?.agents), ...rows(previous?.quickAgents)].filter((row) => !listed.has(row.id)),
    ...rows(incoming.quickAgents).filter((row) => row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled'),
  ];
  for (const { id } of ended) if (typeof id === 'string') disposeEndedMirror(satelliteId, id);
}

/** Host answers to a shell reattach or close that mean the shell no longer exists for us. */
const SHELL_GONE_CODES: ReadonlySet<unknown> = new Set(['session_not_found', 'session_exited', 'session_expired']);

/** Shown in place of a terminal's history when its satellite can't send it. */
const TERMINAL_UNAVAILABLE_NOTICE = '[Clubhouse: this terminal\'s earlier output is too large to load here. New output appears below, and its screen may be out of step until it next redraws.]\r\n';

interface SatelliteBuffer {
  data: string;
  /** Satellite output seq the buffer includes; absent from older satellites. */
  seq?: number;
  cols?: number;
  rows?: number;
  /** The satellite can't send this terminal's state. */
  unavailable?: boolean;
}

function headerInt(res: Pick<http.IncomingMessage, 'headers'>, name: string): number | undefined {
  const raw = res.headers[name];
  const value = typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** An icon through the satellite's authenticated icon route, as a data URL. */
function fetchSatelliteIcon(sat: SatelliteConnectionInternal, stream: SatelliteStream | undefined, kind: IconKind, id: string): Promise<IconFetchResult> {
  if (!stream || !satelliteStreamCurrent(sat, stream)) return Promise.resolve({ status: 'failed' });
  if (stream.via === 'reverse') {
    return requestSatelliteRaw(sat.fingerprint, {
      method: 'GET', path: `/api/v1/icons/${kind}/${encodeURIComponent(id)}`, timeoutMs: 10_000, maxResponseBytes: REMOTE_ICON_MAX_BYTES,
    }).then((response): IconFetchResult => {
      if (response.status === 404) return { status: 'missing' };
      const type = String(response.headers['content-type'] ?? '');
      if (response.status !== 200 || !type.startsWith('image/')) return { status: 'failed' };
      return { status: 'ok', dataUrl: `data:${type};base64,${response.body.toString('base64')}` };
    }).catch((error): IconFetchResult => {
      appLog('core:annex-client', 'warn', 'Reverse icon request failed', { meta: { fingerprint: sat.fingerprint, error: String(error) } });
      return { status: 'failed' };
    });
  }
  const tlsOptions = pinnedTlsOptionsFor(sat.fingerprint);
  return new Promise<IconFetchResult>((resolve) => {
    let settled = false;
    const once = (result: IconFetchResult) => { if (!settled) { settled = true; resolve(result); } };
    const req = https.get(satelliteUrl(sat, `/api/v1/icons/${kind}/${encodeURIComponent(id)}`), { ...tlsOptions, timeout: 10_000 }, (res) => {
      if (res.statusCode === 404) { res.resume(); once({ status: 'missing' }); return; }
      if (res.statusCode !== 200) { drainRefusal(sat, res); once({ status: 'failed' }); return; }
      const type = String(res.headers['content-type'] ?? '');
      if (!type.startsWith('image/')) { res.resume(); once({ status: 'failed' }); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > REMOTE_ICON_MAX_BYTES) { res.destroy(); once({ status: 'failed' }); return; }
        chunks.push(chunk);
      });
      res.on('end', () => once({ status: 'ok', dataUrl: `data:${type};base64,${Buffer.concat(chunks).toString('base64')}` }));
      res.on('error', () => once({ status: 'failed' }));
      res.on('close', () => once({ status: 'failed' }));
    });
    req.on('error', () => once({ status: 'failed' }));
    req.on('timeout', () => { req.destroy(); once({ status: 'failed' }); });
  });
}

/** Fetch the icons this satellite's snapshot names and doesn't carry, and show them when they arrive. */
function fetchSatelliteLeftOutIcons(sat: SatelliteConnectionInternal): void {
  const stream = sat.stream ?? directSatelliteStream(sat);
  const state = (sat.iconState ??= newRemoteIconState());
  void fetchLeftOutIcons(
    state,
    () => (stream && satelliteStreamCurrent(sat, stream) ? sat.snapshot : null),
    (kind, id) => fetchSatelliteIcon(sat, stream, kind, id),
    () => {
      if (!stream || !satelliteStreamCurrent(sat, stream) || !sat.snapshot) return;
      applyFetchedIcons(state, sat.snapshot);
      broadcastSatellitesChanged();
      broadcastSatelliteEvent(sat.id, 'snapshot', sat.snapshot);
    },
  );
}

function fetchSatelliteBuffer(sat: SatelliteConnectionInternal, agentId: string): Promise<SatelliteBuffer | null> {
  if (sat.state !== 'connected' && reverseControllerReadReady(sat.fingerprint)) {
    return requestSatelliteRaw(sat.fingerprint, {
      method: 'GET', path: `/api/v1/agents/${encodeURIComponent(agentId)}/buffer`, timeoutMs: 5000,
    }).then((response): SatelliteBuffer | null => {
      if (response.status === 503) return { data: '', unavailable: true };
      if (response.status !== 200) return null;
      const cols = headerInt(response, ANNEX_BUFFER_HEADERS.cols), rows = headerInt(response, ANNEX_BUFFER_HEADERS.rows);
      return { data: response.body.toString('utf8'), seq: headerInt(response, ANNEX_BUFFER_HEADERS.seq),
        ...(cols && rows && { cols, rows }),
      };
    }).catch((error): null => {
      appLog('core:annex-client', 'warn', 'Reverse agent buffer request failed', { meta: { fingerprint: sat.fingerprint, agentId, error: String(error) } });
      return null;
    });
  }
  const tlsOptions = pinnedTlsOptionsFor(sat.fingerprint);
  const satelliteId = sat.id;

  return new Promise<SatelliteBuffer | null>((resolve) => {
    let resolved = false;
    const once = (val: SatelliteBuffer | null) => { if (!resolved) { resolved = true; resolve(val); } };
    const url = satelliteUrl(sat, `/api/v1/agents/${encodeURIComponent(agentId)}/buffer`);
    const req = https.get(url, { ...tlsOptions, timeout: 5000 }, (res) => {
      if (res.statusCode === 503) {
        res.resume();
        once({ data: '', unavailable: true });
        return;
      }
      if (res.statusCode !== 200) {
        drainRefusal(sat, res);
        once(null);
        return;
      }
      const cols = headerInt(res, ANNEX_BUFFER_HEADERS.cols);
      const rows = headerInt(res, ANNEX_BUFFER_HEADERS.rows);
      const meta = {
        seq: headerInt(res, ANNEX_BUFFER_HEADERS.seq),
        ...(cols && rows && { cols, rows }),
      };
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => once({ data: Buffer.concat(chunks).toString('utf-8'), ...meta }));
      // A connection reset mid-body ends with 'close' and no 'end'. Without
      // this the shared seed would never settle.
      res.on('error', () => once(null));
      res.on('close', () => once(null));
    });
    req.on('error', (err) => {
      appLog('core:annex-client', 'warn', 'Agent buffer fetch failed', { meta: { satelliteId, agentId, error: err.message } });
      once(null);
    });
    req.on('timeout', () => { req.destroy(); once(null); });
  });
}

/**
 * Replace the local cache with the satellite's buffer plus the live chunks
 * that arrived during the fetch and are not in it.
 *
 * Replacing rather than appending matters: chunks cached before or during
 * the fetch are already in the satellite's buffer, so feeding the buffer on
 * top would hold them twice (#2324).
 */
async function seedFromSatellite(satelliteId: string, agentId: string): Promise<void> {
  const key = `${satelliteId}:${agentId}`;
  const sat = satellites.get(satelliteId);
  // Can't reach satellite: serve whatever local cache we have, and seed on
  // a later request once connected.
  if (!sat || !canRequestSatellite(satelliteId)) return;

  const state = remoteStream(key);
  const epoch = connectionEpochs.get(satelliteId) ?? 0;
  state.seeding = [];
  let fetched: SatelliteBuffer | null = null;
  try {
    fetched = await fetchSatelliteBuffer(sat, agentId);
  } catch (err) {
    // telemetry-exempt: logged; the cache keeps serving the live stream
    appLog('core:annex-client', 'warn', 'Agent buffer seed failed', {
      meta: { satelliteId, agentId, error: err instanceof Error ? err.message : String(err) },
    });
  }
  const during = state.seeding ?? [];
  state.seeding = null;
  // Disconnected during the fetch: output may be missing from both the
  // buffer and the cache, so seed again on a later request. A mirror
  // disposed meanwhile must not come back.
  if (remoteStreams.get(key) !== state || (connectionEpochs.get(satelliteId) ?? 0) !== epoch || seededBuffers.has(key)) return;
  seededBuffers.add(key);
  const bufferKey = remoteBufferKey(satelliteId, agentId);
  if (fetched?.unavailable) {
    // Live output still arrives, so the terminal works, but it can't look like the whole story.
    headlessTerminal.reset(bufferKey, { windowsPty: satelliteWindowsPty(satelliteId) });
    headlessTerminal.feedData(bufferKey, `${TERMINAL_UNAVAILABLE_NOTICE}${during.map((chunk) => chunk.data).join('')}`, state.seq);
    return;
  }
  if (!fetched?.data) {
    // Nothing to seed. An empty cache marks the agent seeded, so the next
    // request does not fetch again.
    headlessTerminal.ensure(bufferKey, { windowsPty: satelliteWindowsPty(satelliteId) });
    return;
  }

  let replay = fetched.data;
  if (fetched.seq !== undefined) {
    let satelliteSeq = fetched.seq;
    for (const chunk of during) {
      replay += unseenPtySuffix(chunk.data, chunk.outputSeq, fetched.seq);
      if (chunk.outputSeq !== undefined) satelliteSeq = Math.max(satelliteSeq, chunk.outputSeq);
    }
    state.satelliteSeq = satelliteSeq;
  }
  // An older satellite's buffer has no seq. Chunks that arrived during the
  // fetch are then most likely in it already; they are dropped, since a
  // duplicated TUI frame stays on screen while a gap is redrawn over.
  headlessTerminal.reset(bufferKey, {
    ...(fetched.cols && fetched.rows && { cols: fetched.cols, rows: fetched.rows }),
    windowsPty: satelliteWindowsPty(satelliteId),
  });
  headlessTerminal.feedData(bufferKey, replay, state.seq);
}

/**
 * The cached buffer for a remote agent, seeded from the satellite on first
 * access. Concurrent callers share one seed fetch.
 */
async function getRemoteBufferSnapshot(satelliteId: string, agentId: string, retryStaleSeed = true): Promise<RemoteBufferSnapshot> {
  const key = `${satelliteId}:${agentId}`;
  const bufferKey = remoteBufferKey(satelliteId, agentId);
  // A seeded key whose cache has gone is seeded again.
  if (!seededBuffers.has(key) || !headlessTerminal.getSize(bufferKey)) {
    let seed = seedsInFlight.get(key);
    if (!seed) {
      const started = { epoch: connectionEpochs.get(satelliteId) ?? 0, promise: Promise.resolve() };
      seedsInFlight.set(key, started);
      // Only its own entry: disposing the mirror may have let a newer seed start.
      started.promise = seedFromSatellite(satelliteId, agentId).finally(() => {
        if (seedsInFlight.get(key) === started) seedsInFlight.delete(key);
      });
      seed = started;
    }
    await seed.promise;
    // A reconnecting view can join a seed from the old connection. That seed
    // is discarded, so fetch once more, but don't loop if the peer keeps flapping.
    if (seed.epoch !== (connectionEpochs.get(satelliteId) ?? 0) && canRequestSatellite(satelliteId)) {
      appLog('core:annex-client', retryStaleSeed ? 'info' : 'warn', 'Agent buffer seed crossed a reconnect', {
        meta: { satelliteId, agentId, retrying: retryStaleSeed },
      });
      if (retryStaleSeed) return getRemoteBufferSnapshot(satelliteId, agentId, false);
    }
  }
  const snap = await headlessTerminal.snapshot(bufferKey);
  return { data: snap?.data ?? '', seq: snap?.seq ?? remoteStreams.get(key)?.seq ?? endedSeqHighWater };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function broadcastSatellitesChanged(): void {
  broadcastToAllWindows(IPC.ANNEX_CLIENT?.SATELLITES_CHANGED || 'annex-client:satellites-changed', getSatellites());
  devicesChanged();
}

function broadcastDiscoveredChanged(): void {
  broadcastToAllWindows(IPC.ANNEX_CLIENT.DISCOVERED_CHANGED, getDiscoveredServices());
}

function broadcastSatelliteEvent(satelliteId: string, type: string, payload: unknown): void {
  receiveRemoteShellReply(satelliteId, type, payload);
  receiveRemoteReorder(satelliteId, type, payload);
  broadcastToAllWindows(
    IPC.ANNEX_CLIENT?.SATELLITE_EVENT || 'annex-client:satellite-event',
    { satelliteId, type, payload },
  );
}

function snapshotAdmissionCurrent(sat: SatelliteConnectionInternal): boolean {
  const stream = sat.stream;
  return !!stream && stream.snapshotAccepted && satelliteStreamCurrent(sat, stream)
    && (stream.via === 'reverse' || sat.ws?.readyState === WebSocket.OPEN)
    && !sat.needsPairing && !sat.snapshotUnavailable
    && !!sat.snapshot && acceptsSnapshotVersion(sat.snapshot.protocolVersion, sat.snapshot.snapshotVersions) && !sat.snapshot.sessionPaused;
}

function toPublicConnection(s: SatelliteConnectionInternal): SatelliteConnection {
  const alias = annexPeers.peekPeerAlias(s.fingerprint) || s.alias;
  const liveStream = s.stream && s.stream.snapshotAccepted && satelliteStreamCurrent(s, s.stream);
  return {
    id: s.id,
    alias,
    icon: s.icon,
    color: s.color,
    fingerprint: s.fingerprint,
    state: liveStream ? 'connected' : s.state,
    host: s.host,
    mainPort: s.mainPort,
    pairingPort: s.pairingPort,
    snapshot: s.snapshot,
    connectionGeneration: connectionEpochs.get(s.id) ?? 0,
    ...(s.snapshotReceipt && snapshotAdmissionCurrent(s) && { snapshotReceipt: s.snapshotReceipt }),
    ...(s.snapshot && s.snapshotAt !== undefined && { snapshotAt: s.snapshotAt }),
    lastError: s.lastError,
    ...(s.snapshotUnavailable && { snapshotUnavailable: true }),
    ...(s.needsPairing && { needsPairing: true }),
    ...(s.problem && s.lastError && { problem: describeAnnexProblem(s.problem.code, alias, { ...s.problem, host: s.host }) }),
  };
}

/**
 * Moves a satellite to `state`. `error` is the raw reason, kept for logs and
 * telemetry; what the person sees is the problem it's classified as (or
 * `problem`, when the caller already knows), saying what happened and what to do.
 */
function setState(
  sat: SatelliteConnectionInternal,
  state: SatelliteState,
  error?: string,
  problem?: { code: AnnexProblemCode; status?: number; port?: number },
): void {
  const prev = sat.state;
  sat.state = state;
  // Preserve cached/offline snapshots for existing readers, but never their new-card admission.
  if (state !== 'connected' || prev !== 'connected') sat.snapshotReceipt = undefined;
  // Output sent while disconnected is in neither cache, and a restarted
  // satellite's seqs start over, so caches are seeded again on reconnect.
  if (prev === 'connected' && state !== 'connected') {
    // Last seen is when it was last confirmed alive, not when it connected.
    const confirmed = lastConfirmed.get(sat.fingerprint.toLowerCase());
    if (confirmed !== undefined) annexPeers.recordLastSeen(sat.fingerprint, new Date(confirmed));
    if (sat.stream) retireSatelliteStream(sat);
    else markRemoteBuffersForReseed(sat.id);
    satelliteEpochs.delete(sat.fingerprint);
    // Membership follows /ws; the separately authenticated control route owns its lifetime.
    networkChannel.closeFor(sat.fingerprint, 'out');
  }
  if (state === 'disconnected') {
    // The reason text stays local; it only picks the registry enum.
    if (prev === 'connected') recordDisconnect(disconnectReasonFor(error));
    connectFailed(sat.fingerprint, connectErrorFor(error));
  }
  if (error !== undefined) {
    sat.problem = problem ?? { code: classifyConnectionError(error) };
    sat.lastError = annexProblemText(describeAnnexProblem(sat.problem.code, sat.alias, { ...sat.problem, host: sat.host }));
  }
  appLog('core:annex-client', error ? 'warn' : 'info', `Satellite state: ${prev} → ${state}`, {
    meta: { fingerprint: sat.fingerprint, alias: sat.alias, ...(error ? { error } : {}) },
  });
  broadcastSatellitesChanged();
  if (prev !== 'connected' && state === 'connected') {
    for (const listener of [...connectedListeners]) {
      try {
        listener(sat.fingerprint.toLowerCase());
      } catch {
        // telemetry-exempt: one listener failing must not stop the others
      }
    }
  }
  noteReachability();
}

const connectedListeners = new Set<(machine: string) => void>();

/** Told each time a connection to a machine opens, with its lowercased fingerprint (#3064). */
export function onSatelliteConnected(listener: (machine: string) => void): () => void {
  connectedListeners.add(listener);
  return () => { connectedListeners.delete(listener); };
}

const snapshotListeners = new Set<(machine: string) => void>();

/** Told each time a machine's snapshot arrives (each connect, and after changes), with its lowercased fingerprint. */
export function onSatelliteSnapshot(listener: (machine: string) => void): () => void {
  snapshotListeners.add(listener);
  return () => { snapshotListeners.delete(listener); };
}

const remoteHelperRoutingListeners = new Set<(machine: string, providers: Record<string, unknown>) => void>();

/**
 * Told opportunistically when an existing remote helper-routing read returns
 * provider quota views (#4764). Never starts a probe or extra network call.
 */
export function onRemoteHelperRoutingRead(listener: (machine: string, providers: Record<string, unknown>) => void): () => void {
  remoteHelperRoutingListeners.add(listener);
  return () => { remoteHelperRoutingListeners.delete(listener); };
}

function satelliteFor(machine: string): SatelliteConnectionInternal | undefined {
  const fp = machine.toLowerCase();
  for (const sat of satellites.values()) if (sat.fingerprint.toLowerCase() === fp) return sat;
  return undefined;
}

/** Whether this machine is connected to `machine` now (#3064). */
export function isMachineConnected(machine: string): boolean {
  return satelliteFor(machine)?.state === 'connected';
}

/** The pinned connection's key for `machine`, which the chat routes take. */
export function satelliteKeyFor(machine: string): string | undefined {
  return satelliteFor(machine)?.fingerprint;
}

/** That machine's Dispatcher chat agent, from its last snapshot (#3352); undefined while it's off or unknown. */
export function machineDispatcherAgentId(machine: string): string | undefined {
  const agent = (satelliteFor(machine)?.snapshot as { dispatcher?: { agent?: { id?: unknown } | null } | null } | null | undefined)?.dispatcher?.agent;
  return typeof agent?.id === 'string' ? agent.id : undefined;
}

/** The name this machine knows `machine` by. */
export function machineAlias(machine: string): string | undefined {
  return satelliteFor(machine)?.alias || undefined;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

/**
 * Wrap bare IPv6 literals in brackets so they're valid in a URL authority.
 * mDNS/Bonjour discovery can hand back link-local IPv6 addresses (e.g.
 * `fe80::…`); interpolating one unbracketed makes `new URL()`, http(s).request,
 * and `new WebSocket()` throw `ERR_INVALID_URL`. IPv4 addresses and hostnames
 * pass through unchanged.
 */
export function bracketHost(host: string): string {
  return net.isIPv6(host) ? `[${host}]` : host;
}

function httpGet(host: string, port: number, path: string, signal: AbortSignal): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://${bracketHost(host)}:${port}${path}`, { signal }, (res) => {
      // Collect raw bytes and decode once — per-chunk string coercion corrupts
      // multi-byte UTF-8 characters split across chunk boundaries.
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer | string) => { chunks.push(typeof c === 'string' ? Buffer.from(c) : c); });
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.setTimeout(10_000, () => { req.destroy(); reject(new Error('timeout')); });
  });
}

/**
 * TLS options for every connection to a paired satellite: the WebSocket, the
 * buffer fetch and each REST call. The satellite must show the certificate
 * stored when it was paired, checked during the handshake, so nothing (not even
 * the request line) reaches anything else. A peer with no usable pin gets
 * options no handshake can satisfy.
 */
function pinnedTlsOptionsFor(fingerprint: string): tls.ConnectionOptions {
  const peer = annexPeers.getPeer(fingerprint);
  if (peer && !annexPeers.peerNeedsPairing(peer)) {
    try {
      return annexTls.createPinnedTlsClientOptions(annexIdentity.getOrCreateIdentity(), {
        certPem: peer.tlsCertificatePem!,
        fingerprint: peer.tlsCertificateFingerprint!,
      });
    } catch (err) { // telemetry-exempt: logged, and the peer then fails closed as needing pairing
      appLog('core:annex-client', 'warn', 'Stored satellite certificate is unusable', {
        meta: { fingerprint, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
  return {
    ca: [],
    rejectUnauthorized: true,
    checkServerIdentity: () => Object.assign(new Error(NEEDS_PAIRING_MESSAGE), { code: NEEDS_PAIRING_CODE }),
  };
}

const NEEDS_PAIRING_CODE = 'ERR_ANNEX_NEEDS_PAIRING';
const NEEDS_PAIRING_MESSAGE = 'This pairing is from an older version of Clubhouse. Pair again to connect.';
const PEER_NOT_PAIRED_MESSAGE = 'This computer is no longer paired there. Pair again to connect.';
const CERT_EXPIRED_MESSAGE = "That computer's certificate has expired. Pair again to connect.";
const CERT_NOT_YET_VALID_MESSAGE = "That computer's certificate isn't valid yet. Check the date and time on both computers, then retry.";
const certMismatchMessage = (alias: string) => `${alias} showed a different certificate. If it was reset, pair again.`;
/** TLS errors meaning the server showed a certificate other than the pinned one. */
const MISMATCH_CODES = ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID'];

function satelliteUrl(sat: SatelliteConnectionInternal, urlPath: string, scheme: 'https' | 'wss' = 'https'): string {
  return `${scheme}://${bracketHost(sat.host)}:${sat.mainPort}${urlPath}`;
}

/**
 * Stops automatic reconnects. `pairing` and `mismatch` show the satellite as needing
 * pairing again; `clock` only waits for the person to retry.
 */
function haltSatellite(sat: SatelliteConnectionInternal, kind: 'pairing' | 'mismatch' | 'clock', message: string, problem: AnnexProblemCode): void {
  sat.connectionAttempt = undefined;
  sat.halt = kind;
  sat.needsPairing = kind !== 'clock';
  abortSatelliteRequests(sat.fingerprint);
  retireSatelliteStream(sat);
  abortControllerReads(sat.fingerprint);
  stopHeartbeat(sat);
  if (sat.reconnectTimer) {
    clearTimeout(sat.reconnectTimer);
    sat.reconnectTimer = null;
  }
  if (sat.ws) {
    const ws = sat.ws;
    sat.ws = null;
    try { ws.terminate(); } catch { /* telemetry-exempt: closing a socket that may be gone */ }
  }
  if (kind !== 'clock') networkChannel.closeFor(sat.fingerprint, 'out');
  annexControl.closeFor(sat.fingerprint, 'out');
  appLog('core:annex-client', 'warn', `Stopped reconnecting to ${sat.alias}: ${message}`, { meta: { fingerprint: sat.fingerprint } });
  setState(sat, 'disconnected', message, { code: problem });
}

function markNeedsPairing(sat: SatelliteConnectionInternal, refusal: PairingRefusal): void {
  haltSatellite(sat, 'pairing', refusal.message, refusal.problem);
}

interface PairingRefusal { message: string; problem: AnnexProblemCode }

/** The refusal codes that mean pairing again is the only way back. */
function needsPairingRefusalFor(code: unknown): PairingRefusal | null {
  if (code === 'needs_pairing') return { message: NEEDS_PAIRING_MESSAGE, problem: 'old-pairing' };
  if (code === 'peer_not_paired') return { message: PEER_NOT_PAIRED_MESSAGE, problem: 'removed-there' };
  return null;
}

const OLD_PAIRING: PairingRefusal = { message: NEEDS_PAIRING_MESSAGE, problem: 'old-pairing' };

/** A TLS error that waiting won't fix: stop, and say what will. */
function haltForTlsError(sat: SatelliteConnectionInternal, err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  if (code === NEEDS_PAIRING_CODE) { haltSatellite(sat, 'pairing', NEEDS_PAIRING_MESSAGE, 'old-pairing'); return true; }
  if (code === 'CERT_HAS_EXPIRED') { haltSatellite(sat, 'pairing', CERT_EXPIRED_MESSAGE, 'cert-expired'); return true; }
  if (code === 'CERT_NOT_YET_VALID') { haltSatellite(sat, 'clock', CERT_NOT_YET_VALID_MESSAGE, 'cert-not-yet-valid'); return true; }
  if (code && (code === annexTls.PIN_MISMATCH_CODE || MISMATCH_CODES.includes(code))) {
    // A loopback address on this machine's own Annex port reaches this machine, not the satellite (#3608):
    // say so, and don't count it as the satellite showing another certificate.
    if (hitsOwnListener(sat)) { sat.ownListenerHits = (sat.ownListenerHits ?? 0) + 1; return false; }
    // Another server at one of several addresses (a typo, or another service on that port):
    // move on to the next. Only when every address shows another certificate does it stop.
    sat.mismatches = (sat.mismatches ?? 0) + 1;
    if (sat.mismatches + (sat.ownListenerHits ?? 0) < candidatesFor(sat).length) return false;
    haltSatellite(sat, 'mismatch', certMismatchMessage(sat.alias), 'cert-mismatch');
    return true;
  }
  return false;
}

/**
 * The ports this machine's Annex listeners are bound to now (#3608), from the server. Not the
 * remembered ports: after a move, the remembered one belongs to whatever took it, which may
 * be a forward. Nothing while the server is off, since then nothing of Annex's is listening.
 */
let ownListenerPorts: () => { mainPort?: number; pairingPort?: number } = () => ({});

export function setOwnListenerPortsProvider(provider: (() => { mainPort?: number; pairingPort?: number }) | null): void {
  ownListenerPorts = provider ?? (() => ({}));
}

/** Whether the satellite's current address is a loopback one on this machine's own Annex port. */
function hitsOwnListener(sat: SatelliteConnectionInternal): boolean {
  return !!sat.host && !!sat.mainPort && routeCollision({ host: sat.host, port: sat.mainPort }, ownListenerPorts(), [])?.kind === 'own-listener';
}

/** A REST answer of 401 needs_pairing or peer_not_paired means what it does on the WebSocket. */
function noteRestRefusal(sat: SatelliteConnectionInternal, status: number | undefined, text: string): void {
  if (status !== 401) return;
  let code: unknown;
  try { code = (JSON.parse(text) as { error?: unknown }).error; } catch { /* telemetry-exempt: not JSON, so not a pairing refusal */ }
  const refusal = needsPairingRefusalFor(code);
  if (refusal) markNeedsPairing(sat, refusal);
}

/** Drains a non-200 REST answer, noting a pairing refusal. */
function drainRefusal(sat: SatelliteConnectionInternal, res: http.IncomingMessage): void {
  if (res.statusCode !== 401) { res.resume(); return; }
  void readSmallBody(res).then((text) => noteRestRefusal(sat, res.statusCode, text));
}

function readSmallBody(res: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 16 * 1024) chunks.push(chunk);
    });
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', () => resolve(''));
    res.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

// ---------------------------------------------------------------------------
// Connection management
// ---------------------------------------------------------------------------

interface RemoteIdentity {
  fingerprint: string;
  alias: string;
  icon: string;
  color: string;
  publicKey: string;
}

/**
 * The best address a Bonjour announcement gave (#3058): a routable IPv4 address
 * first, then IPv6 (unique-local, then global), never loopback or link-local.
 * Falls back to the sender's address, then the announced name.
 */
function serviceHost(service: RemoteService): string {
  return rankAddresses(service.addresses ?? [])[0] || service.referer?.address || service.host || '';
}

async function identifyService(service: RemoteService, signal: AbortSignal): Promise<RemoteIdentity | null> {
  const discoverStartMs = Date.now();
  const txt = service.txt || {};
  // Prefer resolved IP addresses over hostname — on Linux os.hostname() returns a
  // bare name (e.g. "desk") that macOS cannot resolve, while .local hostnames from
  // macOS work fine.  The addresses array and referer.address are always IPs.
  const host = serviceHost(service);
  if (!host) return null;

  // V2 services have a pairingPort in TXT
  const pPort = txt.pairingPort ? parseInt(txt.pairingPort, 10) : service.port;
  if (!pPort) return null;

  try {
    const res = await httpGet(host, pPort, '/api/v1/identity', signal);
    if (res.status !== 200) {
      appLog('core:annex-client', 'warn', 'Identity request failed', { meta: { host, port: pPort, status: res.status } });
      recordDiscover(discoverStartMs, host, 'identity_unreachable');
      return null;
    }
    const identity = JSON.parse(res.body);
    if (!identity.fingerprint) {
      appLog('core:annex-client', 'warn', 'Identity response missing fingerprint', { meta: { host, port: pPort } });
      recordDiscover(discoverStartMs, host, 'identity_invalid');
      return null;
    }
    recordDiscover(discoverStartMs, host);
    return {
      fingerprint: identity.fingerprint,
      alias: identity.alias || 'Unknown',
      icon: identity.icon || 'computer',
      color: identity.color || 'indigo',
      publicKey: identity.publicKey || '',
    };
  } catch (err) {
    if (signal.aborted) return null; // discovery was stopped, not an unreachable device
    appLog('core:annex-client', 'warn', 'Identity request error', {
      meta: { host, port: pPort, error: err instanceof Error ? err.message : String(err) },
    });
    recordDiscover(discoverStartMs, host, err instanceof SyntaxError ? 'identity_invalid' : 'identity_unreachable');
    return null;
  }
}

async function connectToSatellite(sat: SatelliteConnectionInternal): Promise<void> {
  if (sat.reconnectTimer) { clearTimeout(sat.reconnectTimer); sat.reconnectTimer = null; }
  const attempt = Symbol('satellite connection');
  sat.connectionAttempt = attempt;
  sat.snapshotUnavailable = false;
  const peer = annexPeers.getPeer(sat.fingerprint);
  if (!peer || annexPeers.peerNeedsPairing(peer)) {
    markNeedsPairing(sat, OLD_PAIRING);
    return;
  }
  sat.needsPairing = false;
  sat.halt = null;
  if (peer.networkPending) {
    // A phone's introduction can arrive on only one computer. Probe membership
    // with the pinned certificate; never open a control socket until both agree.
    setState(sat, 'disconnected');
    if (!networkChannel.hasChannel(sat.fingerprint)) {
      networkChannel.connectTo(sat.fingerprint, sat.host, sat.mainPort, pinnedTlsOptionsFor(sat.fingerprint));
    }
    // Keep a probe timer even while an inbound or outgoing channel is open.
    // Either can disappear last; retries must not belong to one socket's close.
    scheduleReconnect(sat);
    return;
  }
  setState(sat, 'connecting');
  connectStarted(sat.fingerprint, sat.host);

  const attemptConnection = (): void => {
    const expectedPin = annexPeers.getPeer(sat.fingerprint)?.tlsCertificateFingerprint;
    const tlsOptions = pinnedTlsOptionsFor(sat.fingerprint);
    const wsUrl = satelliteUrl(sat, `/ws?client=desktop&streamScope=1&snapshotMin=${SNAPSHOT_VERSIONS.min}&snapshotMax=${SNAPSHOT_VERSIONS.max}&approvalFeatures=${DESKTOP_CLIENT_APPROVAL_FEATURES.join(',')}`, 'wss');

    appLog('core:annex-client', 'info', 'Connecting to satellite', {
      meta: { fingerprint: sat.fingerprint, host: sat.host, port: sat.mainPort },
    });

    // The pinned certificate is checked during the TLS handshake, before the upgrade request is written.
    const ws = new WebSocket(wsUrl, { ...tlsOptions, handshakeTimeout: 10_000, headers: { [ANNEX_CLIENT_HEADER]: serializeAnnexClientHeader(localAnnexClientInfo())! } });
    ws.on('upgrade', (response) => {
      if (sat.ws !== ws || sat.connectionAttempt !== attempt) return;
      if (expectedPin && response.headers?.[ANNEX_SERVER_HEADER] !== undefined) annexPeers.recordClientInfo(sat.fingerprint, expectedPin, parseAnnexClientHeader(response.headers?.[ANNEX_SERVER_HEADER]));
    });

    sat.ws = ws;

    // The satellite answered the upgrade with an error. 401 needs_pairing / peer_not_paired is final.
    ws.on('unexpected-response', (req, res) => {
      if (sat.ws !== ws) return;
      sat.ws = null;
      void readSmallBody(res).then((text) => {
        try { req.destroy(); } catch { /* telemetry-exempt: closing a refused upgrade */ }
        try { ws.terminate(); } catch { /* telemetry-exempt: closing a refused upgrade */ }
        // Cleanup above belongs only to the refused socket. A later attempt (or
        // disconnect/stop) owns the record now, even when the record is reused.
        if (satellites.get(sat.fingerprint) !== sat || sat.connectionAttempt !== attempt) return;
        let code: unknown;
        try { code = (JSON.parse(text) as { error?: unknown }).error; } catch { /* telemetry-exempt: a refusal without a JSON body is handled as a plain one */ }
        const refusal = needsPairingRefusalFor(code);
        if (refusal) { markNeedsPairing(sat, refusal); return; }
        const status = res.statusCode ?? 0;
        setState(sat, 'disconnected', `Unexpected server response: ${status}`, { code: classifyRefusal(status, code), status });
        if (!sat.reconnectTimer) scheduleReconnect(sat);
      });
    });

    ws.on('open', () => {
      if (sat.ws !== ws) return;
      appLog('core:annex-client', 'info', 'Connected to satellite', {
        meta: { fingerprint: sat.fingerprint, host: sat.host, port: sat.mainPort },
      });
      statusConnectedAt.set(ws, { connectedAt: new Date().toISOString(), epoch: ++nextStatusConnection });
      connectAuthMode(sat.fingerprint, 'mtls');
      setState(sat, 'connected');
      sat.mismatches = 0;
      sat.ownListenerHits = 0;
      // Remembered, so it's found again after a restart without waiting for discovery (#3058).
      // A typed address is kept as typed instead: clearing it then forgets it, and its port stays its own.
      if (sat.candidateSource === 'typed') annexPeers.updateLastSeen(sat.fingerprint);
      else if (sat.candidateSource === 'discovered') annexPeers.noteReached(sat.fingerprint, sat.host, sat.mainPort, 'discovered');
      else annexPeers.noteReached(sat.fingerprint, sat.host, sat.mainPort);
      sat.candidateIndex = 0;
      // The membership channel (#3060), to the same address and certificate.
      networkChannel.connectTo(sat.fingerprint, sat.host, sat.mainPort, pinnedTlsOptionsFor(sat.fingerprint));
      // The control connection (#3613 P3), so it can send requests back over this route. Only to an
      // active desktop member, only while this machine serves; an older Clubhouse refuses it and nothing changes.
      annexControl.connectTo(sat.fingerprint, sat.host, sat.mainPort, pinnedTlsOptionsFor(sat.fingerprint), annexPeers.getPeer(sat.fingerprint)?.tlsCertificateFingerprint);
      confirmConnectivity(sat);
      startHeartbeat(sat);
    });

    ws.on('pong', () => {
      if (sat.ws !== ws) return;
      confirmConnectivity(sat);
      const sentAt = pingSentAt.get(sat);
      if (sentAt !== undefined) {
        pingSentAt.delete(sat);
        recordHeartbeatRtt(Date.now() - sentAt);
      }
      // Clear the pong timeout — connection is alive
      if (sat.pongTimeout) {
        clearTimeout(sat.pongTimeout);
        sat.pongTimeout = null;
      }
    });

    // A socket that's been replaced can still report while it closes, and none of that is about the new one.
    ws.on('message', (data) => {
      if (sat.ws !== ws) return;
      try {
        const msg = JSON.parse(data.toString());
        handleSatelliteMessage(sat, msg);
      } catch {
        appLog('core:annex-client', 'warn', 'Malformed JSON from satellite', {
          meta: { fingerprint: sat.fingerprint, preview: '[malformed satellite frame]' },
        });
      }
    });

    ws.on('close', (code, reason) => {
      if (sat.ws !== ws) return;
      if (code !== 1000 && code !== 1001) annexLinkHealth.record(sat.fingerprint, 'events', 'out', 'error', 'connection closed');
      sat.ws = null;
      stopHeartbeat(sat);
      // The satellite removed this pairing; reconnecting would only be refused.
      const refusal = needsPairingRefusalFor(reason?.toString());
      if (refusal) { markNeedsPairing(sat, refusal); return; }
      if (sat.state === 'connected') {
        setState(sat, 'disconnected', 'Connection closed');
        if (!sat.reconnectTimer) scheduleReconnect(sat);
      }
    });

    ws.on('error', (err) => {
      if (sat.ws !== ws) return;
      stopHeartbeat(sat);
      annexLinkHealth.record(sat.fingerprint, 'events', 'out', statusConnectedAt.has(ws) ? 'error' : classifyConnectionError(err) === 'timeout' ? 'handshake-timeout' : 'error', err);
      if (haltForTlsError(sat, err)) { sat.ws = null; return; }
      const errorText = (err && typeof err === 'object' && 'message' in err) ? String((err as Error).message) : String(err);

      // Downgrade to 'warn' after 3 consecutive reconnect attempts to reduce log noise
      const level = sat.reconnectAttempt >= 3 ? 'warn' : 'error';
      appLog('core:annex-client', level, 'WebSocket error', {
        meta: { code: classifyConnectionError(err), attempt: sat.reconnectAttempt },
      });
      sat.ws = null;
      const ownListener = classifyConnectionError(err) === 'cert-mismatch' && hitsOwnListener(sat);
      setState(sat, 'disconnected', errorText, ownListener ? { code: 'own-listener', port: sat.mainPort } : { code: classifyConnectionError(err) });
      if (!sat.reconnectTimer) scheduleReconnect(sat);
    });
  };

  try {
    attemptConnection();
  } catch (err) {
    setState(sat, 'disconnected', err instanceof Error ? err.message : 'Connection failed');
    scheduleReconnect(sat);
  }
}

/** A replacement stream starts its own sequence, including after host restart. */
const streamsWithSnapshot = new WeakSet<SatelliteStream>();

/** Revoke admission before closing: synchronous close callbacks must see no live stream. */
function rejectSnapshotVersion(sat: SatelliteConnectionInternal, stream: SatelliteStream, remote: unknown): void {
  retireSatelliteStream(sat);
  setState(sat, 'disconnected', 'Incompatible Annex version', { code: snapshotVersionProblem(remote) });
  if (stream.via === 'direct') {
    const ws = stream.ws;
    if (sat.ws === ws) sat.ws = null;
    stopHeartbeat(sat);
    ws?.terminate();
  }
}

function handleSatelliteMessage(sat: SatelliteConnectionInternal, msg: Record<string, unknown>): void {
  const stream = sat.stream ?? directSatelliteStream(sat);
  if (!stream || !satelliteStreamCurrent(sat, stream)) return;
  const type = msg.type as string;
  // Voice call events go only to the window that owns the call (annex-voice-remote), never to every window.
  if (typeof type === 'string' && type.startsWith('voice.')) {
    try { remoteVoiceFrameHandler?.(sat.fingerprint, type, msg.payload ?? msg); } catch { /* telemetry-exempt: a bad frame drops; the handler logs nothing from it */ }
    return;
  }

  switch (type) {
    case ANNEX_STREAM_SCOPE_FRAME:
      if (isAnnexStreamScope(msg.payload)) {
        if (privateStreamScopes.get(stream) !== msg.payload.token) { retirePrivateScope(stream); privateStreamScopes.set(stream, msg.payload.token); }
      } else retirePrivateScope(stream);
      return;
    case 'snapshot:incompatible':
      rejectSnapshotVersion(sat, stream, msg.payload);
      return;
    case 'snapshot': {
      const incoming = msg.payload as SatelliteSnapshot;
      if (!incoming || !acceptsSnapshotVersion(incoming.protocolVersion, incoming.snapshotVersions)) {
        rejectSnapshotVersion(sat, stream, incoming?.snapshotVersions ?? (Number.isSafeInteger(incoming?.protocolVersion)
          ? { min: incoming.protocolVersion, max: incoming.protocolVersion } : undefined));
        return;
      }
      connectSucceeded(sat.fingerprint);
      sat.reconnectAttempt = 0;
      // A socket's first snapshot always stands. Seq only orders frames on one connection,
      // and restarts from zero when the satellite does, so a stale check would refuse it for good.
      if (!sat.snapshot || !streamsWithSnapshot.has(stream) || incoming.lastSeq >= sat.snapshot.lastSeq) {
        streamsWithSnapshot.add(stream);
        sat.lastError = null;
        sat.problem = null;
        sat.snapshotUnavailable = false;
        // Left out for size, so what's known still stands, and a new connection fetches it.
        const omitted = incoming.snapshotTruncated?.omitted?.includes('canvasState');
        if (omitted) {
          incoming.canvasState ??= sat.snapshot?.canvasState;
          incoming.appCanvasState ??= sat.snapshot?.appCanvasState;
        } else {
          // It has every canvas, from after any fetch still running began.
          canvasRefetches.get(stream)?.forEach((refetch) => { refetch.superseded = true; });
        }
        sat.iconState ??= newRemoteIconState();
        applyFetchedIcons(sat.iconState, incoming);
        const previousRequests = new Set([
          ...(sat.snapshot?.grantRequests ?? []), ...(sat.snapshot?.pendingGrantRequests ?? []),
        ].map((row) => row.requestId));
        for (const requestId of new Set([...(incoming.grantRequests ?? []), ...(incoming.pendingGrantRequests ?? [])].map((row) => row.requestId))) {
          if (!previousRequests.delete(requestId)) appLog('core:annex', 'info', 'Remote approval received', {
            meta: { machine: sat.fingerprint, requestId, source: 'snapshot' },
          });
        }
        for (const requestId of previousRequests) appLog('core:annex', 'info', 'Remote approval resolved', {
          meta: { machine: sat.fingerprint, requestId, source: 'snapshot' },
        });
        disposeMirrorsEndedBySnapshot(sat.id, sat.snapshot, incoming);
        sat.snapshot = incoming;
        sat.snapshotAt = Date.now();
        stream.snapshotAccepted = true;
        sat.snapshotReceipt = snapshotAdmissionCurrent(sat) ? randomUUID() : undefined;
        void import('./connection-card').then((m) => {
          if (satelliteStreamCurrent(sat, stream)) return m.rememberConnectionSnapshot(sat.fingerprint, incoming);
        }).catch((error) => {
          appLog('core:annex', 'warn', 'Could not save the network connection directory', { meta: { error: error instanceof Error ? error.message : String(error) } });
        });
        broadcastSatellitesChanged();
        broadcastSatelliteEvent(sat.id, 'snapshot', incoming);
        for (const listener of [...snapshotListeners]) {
          try { listener(sat.fingerprint.toLowerCase()); } catch { /* telemetry-exempt: one listener failing must not stop the others */ }
        }
        if (omitted) void fetchOmittedCanvases(sat);
        fetchSatelliteLeftOutIcons(sat);
      }
      break;
    }

    case 'session:paused': {
      sat.snapshotReceipt = undefined;
      broadcastSatelliteEvent(sat.id, type, msg.payload);
      break;
    }

    case 'grant_request:opened':
    case 'grant_request:resolved': {
      const payload = msg.payload as { requestId?: string; requestIds?: string[] } | undefined;
      appLog('core:annex', 'info', type === 'grant_request:opened' ? 'Remote approval received' : 'Remote approval resolved', {
        meta: { machine: sat.fingerprint, source: 'event', ...(type === 'grant_request:opened'
          ? { requestId: payload?.requestId } : { count: payload?.requestIds?.length ?? 0 }) },
      });
      broadcastSatelliteEvent(sat.id, type, msg.payload);
      break;
    }

    case 'error': {
      const shellError = msg.payload as { op?: unknown; sessionId?: unknown; message?: unknown } | undefined;
      if (shellError?.op === 'pty:reattach-shell' && typeof shellError.sessionId === 'string') {
        const state = remoteStreams.get(`${sat.id}:${shellError.sessionId}`);
        if (state?.reattaching) clearTimeout(state.reattaching.timer);
        delete state?.reattaching;
      }
      if ((shellError?.op === 'pty:reattach-shell' || shellError?.op === 'pty:close')
        && typeof shellError.sessionId === 'string' && SHELL_GONE_CODES.has(shellError.message)) {
        disposeEndedMirror(sat.id, shellError.sessionId);
      }
      if ((msg.payload as { message?: unknown } | undefined)?.message === 'snapshot_failed') {
        sat.snapshotUnavailable = true;
        sat.snapshotReceipt = undefined;
        connectFailed(sat.fingerprint, 'unknown');
        broadcastSatellitesChanged();
      }
      broadcastSatelliteEvent(sat.id, type, msg.payload);
      break;
    }

    case 'pty:reattach-shell:ack': {
      const shell = msg.payload as { sessionId?: unknown; buffer?: unknown; outputSeq?: unknown; cols?: unknown; rows?: unknown };
      if (typeof shell.sessionId === 'string' && typeof shell.buffer === 'string') {
        const key = `${sat.id}:${shell.sessionId}`;
        const state = remoteStream(key);
        const bufferKey = remoteBufferKey(sat.id, shell.sessionId);
        const during = state.reattaching?.chunks ?? [];
        if (state.reattaching) clearTimeout(state.reattaching.timer);
        delete state.reattaching;
        let replay = shell.buffer;
        if (typeof shell.outputSeq === 'number') {
          let satelliteSeq = shell.outputSeq;
          for (const chunk of during) {
            replay += unseenPtySuffix(chunk.data, chunk.outputSeq, shell.outputSeq);
            if (chunk.outputSeq !== undefined) satelliteSeq = Math.max(satelliteSeq, chunk.outputSeq);
          }
          state.satelliteSeq = satelliteSeq;
        } else state.satelliteSeq = undefined;
        state.seq += shell.buffer.length;
        state.seeding = null;
        headlessTerminal.reset(bufferKey, {
          ...(typeof shell.cols === 'number' && typeof shell.rows === 'number' && { cols: shell.cols, rows: shell.rows }),
          windowsPty: satelliteWindowsPty(sat.id),
        });
        headlessTerminal.feedData(bufferKey, replay, state.seq);
        seededBuffers.add(key);
      }
      broadcastSatelliteEvent(sat.id, type, msg.payload);
      break;
    }

    case 'pty:data': {
      // Cache remotely-received PTY data locally for instant buffer replay
      const ptyPayload = msg.payload as { agentId?: string; data?: string; outputSeq?: unknown };
      if (ptyPayload?.agentId && ptyPayload?.data) {
        const outputSeq = typeof ptyPayload.outputSeq === 'number' ? ptyPayload.outputSeq : undefined;
        const fresh = cacheRemotePtyData(sat.id, ptyPayload.agentId, ptyPayload.data, outputSeq);
        if (fresh.data) broadcastSatelliteEvent(sat.id, type, { ...ptyPayload, data: fresh.data, seq: fresh.seq });
      } else {
        broadcastSatelliteEvent(sat.id, type, msg.payload);
      }
      break;
    }

    case 'pty:exit':
    case 'pty:close:ack': {
      broadcastSatelliteEvent(sat.id, type, msg.payload);
      // An exit names an agent or shell; a close ack, the shell this computer closed.
      const ended = msg.payload as { agentId?: unknown; sessionId?: unknown } | undefined;
      const id = type === 'pty:exit' ? ended?.agentId : ended?.sessionId;
      if (typeof id === 'string') disposeEndedMirror(sat.id, id);
      break;
    }

    case 'hook:event':
    case 'agent:status':
    case 'structured:event': // satellites on versions before structured mode was removed
    case 'agent:spawned':
    case 'agent:woken':
    case 'agent:completed':
    case 'canvas:mutation:error':
    case 'permission:request':
    case 'permission:response':
    case 'theme:changed':
      broadcastSatelliteEvent(sat.id, type, msg.payload);
      break;

    case 'canvas:state':
      // Kept too: a snapshot that leaves canvases out is refilled from here, and would otherwise put old ones back.
      canvasEventsDuringFetch.get(stream)?.push(msg.payload as CanvasStateEvent);
      canvasRefetches.get(stream)?.get(canvasKey(msg.payload as CanvasStateEvent))?.changes.push(msg.payload as CanvasStateEvent);
      if ((msg.payload as CanvasStateEvent).stateOmitted) {
        void refetchOmittedCanvas(sat, msg.payload as CanvasStateEvent);
        break;
      }
      if (sat.snapshot) sat.snapshot = withCanvasEvent(sat.snapshot, msg.payload as CanvasStateEvent);
      broadcastSatelliteEvent(sat.id, type, msg.payload);
      break;

    default:
      // Forward any unknown message types
      broadcastSatelliteEvent(sat.id, type, msg.payload);
      break;
  }
}

/** Connections that have fetched their canvases. Later changes come as `canvas:state`. */
const streamsWithCanvases = new WeakSet<SatelliteStream>();
/** Changes that arrive while a connection's fetch is running: they go on top of what it returns. */
const canvasEventsDuringFetch = new WeakMap<SatelliteStream, CanvasStateEvent[]>();
/** The projects a connection has asked for canvases, once it's done its first fetch. */
const canvasProjectsAsked = new WeakMap<SatelliteStream, Set<string>>();

interface CanvasStateEvent {
  projectId?: string | null;
  scope?: string;
  /** The change was too large for a frame, so this only says what changed. */
  stateOmitted?: { version: number; bytes: number };
  state?: { canvasId: string; name: string; views: unknown[]; viewport: unknown; nextZIndex: number; zoomedViewId: string | null; selectedViewId?: string | null; allCanvasTabs?: Array<{ id: string; name: string }>; activeCanvasId?: string; wireDefinitions?: unknown[]; zoneWireDefinitions?: unknown[] };
}
interface CanvasStateRecord { canvases: Array<{ id: string }>; activeCanvasId: string; wireDefinitions?: unknown[]; zoneWireDefinitions?: unknown[] }

/**
 * One canvas's change on top of everything known, as the renderer merges it, without
 * its id namespacing. With nothing known it's left out: it holds one canvas of perhaps
 * several, so it can't stand for the whole set, and absent keeps what a renderer has.
 */
function mergeCanvasEvent(known: CanvasStateRecord | null | undefined, cs: NonNullable<CanvasStateEvent['state']>): CanvasStateRecord | null | undefined {
  if (!known) return known;
  const canvas = { id: cs.canvasId, name: cs.name, views: cs.views, viewport: cs.viewport, nextZIndex: cs.nextZIndex, zoomedViewId: cs.zoomedViewId, selectedViewId: cs.selectedViewId ?? null };
  const canvases = cs.allCanvasTabs
    ? cs.allCanvasTabs.map((tab) => (tab.id === cs.canvasId ? canvas : known.canvases.find((c) => c.id === tab.id) ?? { id: tab.id, name: tab.name, views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0, zoomedViewId: null, selectedViewId: null }))
    : known.canvases.some((c) => c.id === cs.canvasId) ? known.canvases.map((c) => (c.id === cs.canvasId ? canvas : c)) : [...known.canvases, canvas];
  return {
    ...known,
    canvases,
    activeCanvasId: cs.activeCanvasId ?? known.activeCanvasId,
    ...(cs.wireDefinitions && { wireDefinitions: cs.wireDefinitions }),
    ...(cs.zoneWireDefinitions && { zoneWireDefinitions: cs.zoneWireDefinitions }),
  };
}

function withCanvasEvent(snapshot: SatelliteSnapshot, { projectId, scope, state }: CanvasStateEvent): SatelliteSnapshot {
  if (!state) return snapshot;
  if (scope === 'global') return { ...snapshot, appCanvasState: mergeCanvasEvent(snapshot.appCanvasState as CanvasStateRecord | null | undefined, state) };
  if (!projectId) return snapshot;
  const merged = mergeCanvasEvent(snapshot.canvasState?.[projectId] as CanvasStateRecord | undefined, state);
  return merged ? { ...snapshot, canvasState: { ...snapshot.canvasState, [projectId]: merged } } : snapshot;
}

/** One canvas change too large to send: a fetch running, and what's come since. */
interface CanvasRefetch { changes: CanvasStateEvent[]; again: boolean; superseded: boolean }
const canvasRefetches = new WeakMap<SatelliteStream, Map<string, CanvasRefetch>>();
const canvasKey = ({ projectId, scope }: CanvasStateEvent): string => (scope === 'global' ? '' : projectId ?? '');

/**
 * Fetch one project's canvases, or the app's, after a marker said they changed. One at
 * a time for each: a marker during a fetch means one more after it. Changes meanwhile go
 * on top, and a failure keeps what's known until the next marker.
 */
async function refetchOmittedCanvas(sat: SatelliteConnectionInternal, marker: CanvasStateEvent): Promise<void> {
  const stream = sat.stream;
  const key = canvasKey(marker);
  if (!stream || (!key && marker.scope !== 'global')) return;
  const running = canvasRefetches.get(stream) ?? new Map<string, CanvasRefetch>();
  canvasRefetches.set(stream, running);
  const current = running.get(key);
  if (current) {
    current.again = true;
    return;
  }
  const refetch: CanvasRefetch = { changes: [], again: false, superseded: false };
  running.set(key, refetch);
  let state: unknown;
  try {
    ({ state } = await satelliteHttpsRequest(sat.fingerprint, 'GET', key ? `/api/v1/mobile/canvas/${encodeURIComponent(key)}` : '/api/v1/mobile/canvas') as { state: unknown });
  } catch (err) {
    running.delete(key);
    appLog('core:annex', 'warn', 'Could not fetch a canvas too large for a frame', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
    return;
  }
  running.delete(key);
  if (satelliteStreamCurrent(sat, stream) && sat.snapshot && !refetch.superseded && state) {
    const fetched: SatelliteSnapshot = key
      ? { ...sat.snapshot, canvasState: { ...sat.snapshot.canvasState, [key]: state } }
      : { ...sat.snapshot, appCanvasState: state };
    sat.snapshot = refetch.changes.reduce(withCanvasEvent, fetched);
    broadcastSatellitesChanged();
    broadcastSatelliteEvent(sat.id, 'snapshot', sat.snapshot);
  }
  if (refetch.again && satelliteStreamCurrent(sat, stream)) void refetchOmittedCanvas(sat, marker);
}

/**
 * Fetch the canvases a satellite's snapshot left out for size, once per connection,
 * one project at a time, then send them on as a snapshot the renderer already reads.
 */
async function fetchOmittedCanvases(sat: SatelliteConnectionInternal): Promise<void> {
  const stream = sat.stream;
  if (!stream) return;
  if (streamsWithCanvases.has(stream)) {
    void fetchNewProjectCanvases(sat, stream);
    return;
  }
  streamsWithCanvases.add(stream);
  const changes: CanvasStateEvent[] = [];
  canvasEventsDuringFetch.set(stream, changes);
  const canvasState: Record<string, unknown> = {};
  let appCanvasState: unknown = null;
  const projects = (sat.snapshot?.projects ?? []) as Array<{ id: string }>;
  try {
    for (const project of projects) {
      const { state } = await satelliteHttpsRequest(sat.fingerprint, 'GET', `/api/v1/mobile/canvas/${encodeURIComponent(project.id)}`) as { state: unknown };
      if (state) canvasState[project.id] = state;
    }
    ({ state: appCanvasState } = await satelliteHttpsRequest(sat.fingerprint, 'GET', '/api/v1/mobile/canvas') as { state: unknown });
  } catch (err) {
    // Try again on the next snapshot that leaves them out. Until then it keeps what it has.
    streamsWithCanvases.delete(stream);
    canvasEventsDuringFetch.delete(stream);
    appLog('core:annex', 'warn', 'Could not fetch canvases a satellite left out of its snapshot', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
    return;
  }
  canvasEventsDuringFetch.delete(stream);
  canvasProjectsAsked.set(stream, new Set(projects.map((project) => project.id)));
  // Only onto a snapshot still missing them: a full one that arrived meanwhile is newer.
  if (!satelliteStreamCurrent(sat, stream) || !sat.snapshot?.snapshotTruncated?.omitted?.includes('canvasState')) return;
  sat.snapshot = changes.reduce(withCanvasEvent, { ...sat.snapshot, canvasState, ...(appCanvasState ? { appCanvasState } : {}) } as SatelliteSnapshot);
  broadcastSatellitesChanged();
  broadcastSatelliteEvent(sat.id, 'snapshot', sat.snapshot);
  // A marker while this ran: what came back may be from before that change.
  for (const change of changes) {
    if (change.stateOmitted) void refetchOmittedCanvas(sat, change);
  }
  void fetchNewProjectCanvases(sat, stream);
}

/**
 * Canvases for projects that appeared since a connection's first fetch and aren't known.
 * Each is asked for once, one at a time, however many snapshots name it. One that fails
 * waits for the next snapshot that leaves canvases out, as a first fetch does.
 */
async function fetchNewProjectCanvases(sat: SatelliteConnectionInternal, stream: SatelliteStream): Promise<void> {
  const asked = canvasProjectsAsked.get(stream);
  if (!asked || canvasEventsDuringFetch.has(stream)) return;
  const changes: CanvasStateEvent[] = [];
  canvasEventsDuringFetch.set(stream, changes);
  try {
    while (satelliteStreamCurrent(sat, stream) && sat.snapshot?.snapshotTruncated?.omitted?.includes('canvasState')) {
      const projects = sat.snapshot.projects as Array<{ id: string }>;
      const projectId = projects.find((project) => !asked.has(project.id))?.id;
      if (!projectId) return;
      asked.add(projectId);
      if (sat.snapshot.canvasState?.[projectId]) continue;
      changes.length = 0;
      let state: unknown;
      try {
        ({ state } = await satelliteHttpsRequest(sat.fingerprint, 'GET', `/api/v1/mobile/canvas/${encodeURIComponent(projectId)}`) as { state: unknown });
      } catch (err) {
        asked.delete(projectId);
        appLog('core:annex', 'warn', 'Could not fetch canvases for a new project on a satellite', {
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
        return;
      }
      // Only onto a snapshot still missing them, as the first fetch does.
      if (!state || !satelliteStreamCurrent(sat, stream) || !sat.snapshot?.snapshotTruncated?.omitted?.includes('canvasState')) continue;
      const ownChanges = changes.filter((change) => change.projectId === projectId);
      sat.snapshot = ownChanges.reduce(withCanvasEvent, { ...sat.snapshot, canvasState: { ...sat.snapshot.canvasState, [projectId]: state } } as SatelliteSnapshot);
      broadcastSatellitesChanged();
      broadcastSatelliteEvent(sat.id, 'snapshot', sat.snapshot);
      for (const change of ownChanges) {
        if (change.stateOmitted) void refetchOmittedCanvas(sat, change);
      }
    }
  } finally {
    canvasEventsDuringFetch.delete(stream);
  }
}

function startHeartbeat(sat: SatelliteConnectionInternal): void {
  stopHeartbeat(sat);
  const ws = sat.ws;
  if (!ws) return;
  sat.heartbeatInterval = setInterval(() => {
    // A cleared timer may already be queued when resume replaces its socket.
    if (sat.ws !== ws) return;
    if (ws.readyState !== WebSocket.OPEN) {
      stopHeartbeat(sat);
      return;
    }
    // Send ping
    try {
      pingSentAt.set(sat, Date.now());
      ws.ping();
    } catch {
      stopHeartbeat(sat);
      setState(sat, 'disconnected', 'Heartbeat ping failed', { code: 'stopped-answering' });
      scheduleReconnect(sat);
      return;
    }
    // Set pong timeout
    sat.pongTimeout = setTimeout(() => {
      if (sat.ws !== ws) return;
      appLog('core:annex-client', 'warn', 'Heartbeat pong timeout — closing connection', {
        meta: { fingerprint: sat.fingerprint },
        telemetry: { event: 'clubhouse.annex.heartbeat_timeout' },
      });
      sat.ws = null;
      try { ws.terminate(); } catch (err) {
        appLog('core:annex-client', 'debug', 'Failed to terminate WebSocket on heartbeat timeout', {
          meta: { fingerprint: sat.fingerprint, error: err instanceof Error ? err.message : String(err) },
        });
      }
      setState(sat, 'disconnected', 'Heartbeat timeout', { code: 'stopped-answering' });
      stopHeartbeat(sat);
      scheduleReconnect(sat);
    }, PONG_TIMEOUT_MS);
  }, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat(sat: SatelliteConnectionInternal): void {
  pingSentAt.delete(sat);
  if (sat.heartbeatInterval) {
    clearInterval(sat.heartbeatInterval);
    sat.heartbeatInterval = null;
  }
  if (sat.pongTimeout) {
    clearTimeout(sat.pongTimeout);
    sat.pongTimeout = null;
  }
}

/** Explicit connection actions start a fresh retry and telemetry loop. */
function resetReconnect(sat: SatelliteConnectionInternal): void {
  if (sat.reconnectTimer) { clearTimeout(sat.reconnectTimer); sat.reconnectTimer = null; }
  sat.reconnectAttempt = 0;
  resetConnectLoop(sat.fingerprint);
}

function scheduleReconnect(sat: SatelliteConnectionInternal): void {
  if (sat.reconnectTimer) {
    clearTimeout(sat.reconnectTimer);
    sat.reconnectTimer = null;
  }
  // Refused, or a certificate or clock problem: retrying the same way can't help.
  if (sat.halt || sat.needsPairing) return;
  // Stopped or forgotten: this record is no longer the satellite's.
  if (satellites.get(sat.fingerprint) !== sat) return;

  // Check if auto-reconnect is enabled
  const settings = annexSettings.getSettings();
  if (!settings.autoReconnect) {
    appLog('core:annex-client', 'info', 'Auto-reconnect disabled, not scheduling', { meta: { fingerprint: sat.fingerprint } });
    return;
  }

  // Each of its addresses gets a quick try in turn; once all have failed, back off (#3058).
  const candidates = candidatesFor(sat);
  let nextIndex = candidates.length > 0 ? ((sat.candidateIndex ?? 0) + 1) % candidates.length : 0;
  // An address announced during that attempt goes next, at once: it's where the satellite is now.
  const announcedNext = candidates[0]?.source === 'discovered' && !sat.discoveredTried;
  if (announcedNext) nextIndex = 0;
  if (nextIndex === 0) { sat.mismatches = 0; sat.ownListenerHits = 0; }
  sat.candidateIndex = nextIndex;
  let delay: number;
  if (nextIndex !== 0 || announcedNext) {
    delay = NEXT_ADDRESS_DELAY_MS;
  } else {
    // Exponential backoff with jitter: 1s, 2s, 4s, 8s, 30s cap
    // Jitter (0.5–1.5x) prevents thundering herd when multiple satellites reconnect
    const baseDelay = Math.min(1000 * Math.pow(2, sat.reconnectAttempt), 30_000);
    delay = Math.min(30_000, Math.round(baseDelay * (0.5 + Math.random())));
    sat.reconnectAttempt++;
  }
  recordReconnectScheduled(sat.reconnectAttempt, delay);
  appLog('core:annex-client', 'info', `Scheduling reconnect in ${delay}ms (attempt ${sat.reconnectAttempt})`, {
    meta: { fingerprint: sat.fingerprint, alias: sat.alias },
  });

  sat.reconnectTimer = setTimeout(() => {
    sat.reconnectTimer = null;
    if (sat.state === 'disconnected') {
      annexLinkHealth.record(sat.fingerprint, 'events', 'out', 'reconnect');
      useCandidate(sat, candidatesFor(sat));
      connectToSatellite(sat);
    }
  }, delay);
}

/** Delay before trying a satellite's next address, after one fails. */
const NEXT_ADDRESS_DELAY_MS = 250;

/** Every address to try for a satellite, in order (#3058). */
function candidatesFor(sat: SatelliteConnectionInternal): ReachAddress[] {
  const peer = annexPeers.getPeer(sat.fingerprint);
  const port = peer?.mainPort || sat.mainPort;
  const list = reachCandidates({ discovered: sat.discovered, typed: peer?.typedHost, known: peer?.knownHosts, ports: peer?.hostPorts, port });
  // Where it is now (from pairing), if nothing else lists it.
  if (sat.host && sat.mainPort && !list.some((a) => a.host === sat.host.toLowerCase() && a.port === sat.mainPort)) {
    list.push({ host: sat.host, port: sat.mainPort });
  }
  return list;
}

/** Points the satellite at its candidate address for this attempt. */
function useCandidate(sat: SatelliteConnectionInternal, candidates: ReachAddress[]): void {
  if (candidates.length === 0) return;
  const index = (sat.candidateIndex ?? 0) % candidates.length;
  sat.candidateIndex = index;
  sat.host = candidates[index].host;
  sat.mainPort = candidates[index].port;
  sat.candidateSource = candidates[index].source;
  if (candidates[index].source === 'discovered') sat.discoveredTried = true;
}

/** A satellite connection record for a paired peer, not yet connected. */
function newSatellite(peer: { fingerprint: string; alias: string; icon: string; color: string }, state: SatelliteState): SatelliteConnectionInternal {
  return {
    id: peer.fingerprint,
    alias: peer.alias,
    icon: peer.icon,
    color: peer.color,
    fingerprint: peer.fingerprint,
    state,
    host: '',
    mainPort: 0,
    pairingPort: 0,
    snapshot: null,
    lastError: null,
    ws: null,
    reconnectTimer: null,
    reconnectAttempt: 0,
    needsPairing: false,
    heartbeatInterval: null,
    pongTimeout: null,
    discovered: null,
    candidateIndex: 0,
  };
}

/**
 * Connects to every paired satellite with a remembered or typed address, without
 * waiting for discovery (#3058). Discovery still finds the rest, and newer addresses.
 */
function restorePairedSatellites(): void {
  for (const peer of annexPeers.listPeers()) {
    if (!annexPeers.controlledFromHere(peer) || annexPeers.peerNeedsPairing(peer) || satellites.has(peer.fingerprint)) continue;
    const sat = newSatellite(peer, 'disconnected');
    const candidates = candidatesFor(sat);
    if (candidates.length === 0) continue;
    useCandidate(sat, candidates);
    satellites.set(peer.fingerprint, sat);
    connectToSatellite(sat);
  }
  broadcastSatellitesChanged();
}

function disconnectSatellite(sat: SatelliteConnectionInternal): void {
  sat.connectionAttempt = undefined;
  abortSatelliteRequests(sat.fingerprint);
  retireSatelliteStream(sat);
  abortControllerReads(sat.fingerprint);
  appLog('core:annex-client', 'info', 'Disconnecting satellite', {
    meta: { fingerprint: sat.fingerprint, alias: sat.alias, previousState: sat.state },
  });
  stopHeartbeat(sat);
  annexControl.closeFor(sat.fingerprint, 'out');
  if (sat.reconnectTimer) {
    clearTimeout(sat.reconnectTimer);
    sat.reconnectTimer = null;
  }
  if (sat.ws) {
    const ws = sat.ws;
    sat.ws = null;
    try { ws.close(); } catch (err) {
      appLog('core:annex-client', 'debug', 'Failed to close WebSocket during disconnect', {
        meta: { fingerprint: sat.fingerprint, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
  setState(sat, 'disconnected');
}

// ---------------------------------------------------------------------------
// Bonjour discovery
// ---------------------------------------------------------------------------

/** Replaces a discovery socket that couldn't start, after a pause. */
let rediscoverTimer: ReturnType<typeof setTimeout> | null = null;
let discoveryController: AbortController | null = null;
const MDNS_RESTART_DELAY_MS = 30_000;

function discoveryAllowed(): boolean {
  return annexNetworkProfile(process.env, annexSettings.getSettings().loopbackOnly).advertise;
}

function startDiscovery(): void {
  if (bonjourBrowser || !discoveryAllowed()) return;

  const controller = new AbortController();
  discoveryController = controller;
  try {
    // Socket errors are logged, never thrown (#1921).
    bonjourInstance = createBonjour('discover', ({ fatal }) => {
      if (!fatal || rediscoverTimer) return;
      rediscoverTimer = setTimeout(() => {
        rediscoverTimer = null;
        if (!bonjourBrowser) return; // stopped meanwhile
        stopDiscovery();
        startDiscovery();
      }, MDNS_RESTART_DELAY_MS);
      rediscoverTimer.unref?.();
    });
    bonjourBrowser = bonjourInstance.find({ type: 'clubhouse-annex' }, async (service) => {
      if (controller.signal.aborted || !discoveryAllowed()) return;
      const identity = await identifyService(service, controller.signal);
      if (!identity || controller.signal.aborted || !discoveryAllowed()) return;

      const { fingerprint } = identity;
      const txt = service.txt || {};
      const host = serviceHost(service);
      const mainPort = service.port || 0;
      const pairingPort = txt.pairingPort ? parseInt(txt.pairingPort, 10) : service.port || 0;

      // Skip our own identity
      const localIdentity = annexIdentity.getIdentity();
      if (localIdentity && localIdentity.fingerprint === fingerprint) return;

      // Paired peer — only connect to peers we've paired as satellites (not controllers)
      const peerRecord = annexPeers.getPeer(fingerprint);
      if (peerRecord && (annexPeers.controlledFromHere(peerRecord) || !peerRecord.role)) {
        // Remove from discovered if it was there
        if (discoveredServices.has(fingerprint)) {
          discoveredServices.delete(fingerprint);
          broadcastDiscoveredChanged();
        }

        // Skip if we already have this satellite
        if (satellites.has(fingerprint)) {
          const sat = satellites.get(fingerprint)!;
          // An announced address is only a hint. It never moves a live connection; a
          // disconnected satellite tries it, and the pinned certificate decides.
          const live = sat.state === 'connected' || sat.state === 'connecting';
          const hostChanged = host !== sat.host || mainPort !== sat.mainPort;
          if (host && mainPort && (sat.discovered?.host !== host || sat.discovered?.port !== mainPort)) {
            sat.discovered = { host, port: mainPort };
            sat.discoveredTried = false;
            annexControl.refreshConnections();
          }
          if (hostChanged && !live) {
            sat.host = host;
            sat.mainPort = mainPort;
            sat.pairingPort = pairingPort;
            sat.candidateIndex = 0; // the announced address is the first candidate
            sat.candidateSource = 'discovered';
            sat.discoveredTried = true;
          }
          // After a certificate mismatch, a newly announced address gets one more try, through the same pin.
          const halted = sat.halt || sat.needsPairing;
          // A satellite waiting to be found (Retry before discovery saw it) connects now too.
          const waiting = sat.state === 'disconnected' || sat.state === 'discovering';
          // Repeated announcements of the same endpoint must honor its pending backoff.
          if (waiting && (!sat.reconnectTimer || hostChanged) && (!halted || (sat.halt === 'mismatch' && hostChanged)) && sat.host && sat.mainPort) {
            connectToSatellite(sat);
          }
          return;
        }

        const peer = annexPeers.getPeer(fingerprint);
        if (!peer) return;

        const sat = newSatellite(peer, 'discovering');
        sat.host = host;
        sat.mainPort = mainPort;
        sat.pairingPort = pairingPort;
        if (host && mainPort) {
          sat.discovered = { host, port: mainPort };
          sat.candidateSource = 'discovered';
          sat.discoveredTried = true;
        }

        satellites.set(fingerprint, sat);
        annexControl.refreshConnections();
        broadcastSatellitesChanged();

        appLog('core:annex-client', 'info', 'Discovered paired satellite', {
          meta: { fingerprint, alias: peer.alias, host, port: mainPort },
        });

        // Auto-connect over pinned mTLS
        if (host && mainPort) {
          connectToSatellite(sat);
        }
        return;
      }

      // Unpaired peer — track as discovered service
      if (!discoveredServices.has(fingerprint)) {
        discoveredServices.set(fingerprint, {
          fingerprint,
          alias: identity.alias,
          icon: identity.icon,
          color: identity.color,
          host,
          mainPort,
          pairingPort,
          publicKey: identity.publicKey,
        });
        broadcastDiscoveredChanged();

        appLog('core:annex-client', 'info', 'Discovered unpaired service', {
          meta: { fingerprint, alias: identity.alias, host, port: mainPort },
        });
      } else {
        // Update host/port if changed
        const existing = discoveredServices.get(fingerprint)!;
        if (host !== existing.host || mainPort !== existing.mainPort) {
          existing.host = host;
          existing.mainPort = mainPort;
          existing.pairingPort = pairingPort;
          broadcastDiscoveredChanged();
        }
      }
    });

    appLog('core:annex-client', 'info', 'Bonjour discovery started');
  } catch (err) {
    appLog('core:annex-client', 'error', 'Failed to start Bonjour discovery', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  }
}

function stopDiscovery(): void {
  discoveryController?.abort();
  discoveryController = null;
  if (rediscoverTimer) { clearTimeout(rediscoverTimer); rediscoverTimer = null; }
  if (bonjourBrowser) {
    try { bonjourBrowser.stop(); } catch (err) {
      appLog('core:annex-client', 'debug', 'Failed to stop Bonjour browser', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    }
    bonjourBrowser = null;
  }
  if (bonjourInstance) {
    try { bonjourInstance.destroy(); } catch (err) {
      appLog('core:annex-client', 'debug', 'Failed to destroy Bonjour instance', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    }
    bonjourInstance = null;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Physical event sockets only; reverse streams belong to the control link. */
export function getLiveStatusLinks(includeAddresses = false): AnnexLiveLink[] {
  return [...satellites.values()].flatMap((sat): AnnexLiveLink[] => {
    const status = sat.ws && statusConnectedAt.get(sat.ws);
    if (!sat.ws || sat.ws.readyState !== WebSocket.OPEN || !status) return [];
    return [{ id: `${annexLinkId(sat.fingerprint, 'events', 'out')}:${status.epoch}`, healthId: annexLinkId(sat.fingerprint, 'events', 'out'), peerId: sat.fingerprint,
      ...(includeAddresses && { endpoint: { host: sat.host, port: sat.mainPort } }),
      channel: 'events' as const, direction: 'out' as const, transport: annexTransport(sat.host), connectedAt: status.connectedAt,
      controlReady: false, negotiatedFeatures: [], reverseSubscriptionActive: false, duplex: false }];
  });
}

export function getSatellites(): SatelliteConnection[] {
  return Array.from(satellites.values()).map(toPublicConnection);
}

export function getSatellite(fingerprint: string): SatelliteConnection | null {
  const sat = satellites.get(fingerprint);
  return sat ? toPublicConnection(sat) : null;
}

/**
 * Initiate connection to a satellite by fingerprint.
 * The satellite must already be a known peer and must have been paired.
 */
export function connect(fingerprint: string): void {
  pausedControllerReads.delete(fingerprint.toLowerCase());
  let sat = satellites.get(fingerprint);
  if (!sat) {
    const peer = annexPeers.getPeer(fingerprint);
    if (!peer) {
      appLog('core:annex-client', 'warn', 'Cannot connect — unknown peer', { meta: { fingerprint } });
      return;
    }
    sat = newSatellite(peer, 'disconnected');
    satellites.set(fingerprint, sat);
  }

  // Waiting to be found with no address yet: an address learned since (a member's hello) is worth a try.
  const waitingWithoutAddress = sat.state === 'discovering' && !sat.host;
  if (sat.state !== 'disconnected' && !waitingWithoutAddress) {
    appLog('core:annex-client', 'info', 'Satellite already connecting/connected', { meta: { fingerprint } });
    return;
  }

  resetReconnect(sat);
  // A remembered or typed address, if it has one (#3058).
  if (!sat.host || !sat.mainPort) useCandidate(sat, candidatesFor(sat));
  if (sat.host && sat.mainPort) {
    connectToSatellite(sat);
  } else {
    // Will connect when discovered via Bonjour
    setState(sat, 'discovering');
  }
}

export type SetHostResult = { ok: true } | { ok: false; error: string };

/** How long checking a new address may take before it's given up on (#3608). */
export const ROUTE_CHECK_TIMEOUT_MS = 5_000;

/** Why a loopback route can't be saved, in words (#3608). */
function collisionError(collision: RouteCollision, alias: string): string {
  if (collision.kind === 'own-listener') {
    return `Port ${collision.port} is this computer's own Annex port, so that address reaches this computer, not ${alias || 'that computer'}. Forward a different local port to its Annex port, then save that address.`;
  }
  return `Port ${collision.port} on this computer is already saved for ${collision.alias || 'another computer'}. Each computer needs its own forward. Forward a different local port, then save that address.`;
}

/** Why checking a new address failed, in words. The old address is kept either way. */
function routeCheckError(err: unknown, alias: string, host: string): string {
  const code = (err as { code?: string } | null)?.code;
  const name = alias || 'that computer';
  if (code === annexTls.PIN_MISMATCH_CODE || (code && MISMATCH_CODES.includes(code))) {
    return `The computer at that address isn't ${name}: it showed a different certificate. Nothing was changed.`;
  }
  return `${annexProblemText(describeAnnexProblem(classifyConnectionError(err), alias, { host }))} Nothing was changed.`;
}

/**
 * Sets the host name or address a person typed for a satellite (#3058), such as
 * its tailnet name or a local forward, with an optional port. It's this
 * machine's own route there (#3608): kept on this machine and never sent to
 * other members, and adding one needs no pairing and changes no membership.
 *
 * A new address is checked first, with a TLS handshake that must show the
 * satellite's pinned certificate and sends nothing else. Only then, if the
 * satellite's identity, pin and pairing are still what was checked, is it saved.
 * Anything else keeps the old address and any stop on reconnecting. A loopback
 * address on this machine's own Annex port, or one already saved for another
 * device, is refused without touching either listener. An empty value clears it.
 */
export async function setSatelliteHost(fingerprint: string, input: string): Promise<SetHostResult> {
  const peer = annexPeers.getPeer(fingerprint);
  if (!peer || !annexPeers.controlledFromHere(peer)) return { ok: false, error: "That computer isn't one this computer connects to." };
  const value = input.trim();
  const parsed = value ? parseTypedHost(value) : null;
  if (value && !parsed) {
    return { ok: false, error: 'Type a name or address, such as studio.local, a tailnet name or 192.168.1.20, with an optional :port.' };
  }
  const sat = satellites.get(fingerprint);
  if (!parsed) {
    annexPeers.setTypedHost(fingerprint, undefined);
    abortControllerReads(fingerprint);
    appLog('core:annex-client', 'info', 'Typed host cleared for satellite', { meta: { fingerprint } });
    broadcastSatellitesChanged();
    return { ok: true };
  }
  const port = parsed.port ?? (peer.hostPorts && Object.prototype.hasOwnProperty.call(peer.hostPorts, parsed.host) ? peer.hostPorts[parsed.host] : undefined)
    ?? peer.mainPort ?? sat?.mainPort;
  if (!port) {
    return { ok: false, error: "This computer hasn't reached it yet, so add its port too, such as studio.local:9443. Its Annex settings show the port." };
  }
  if (annexPeers.peerNeedsPairing(peer) || peer.networkPending || (sat?.needsPairing && sat.halt !== 'mismatch') || !peer.tlsCertificatePem || !peer.tlsCertificateFingerprint) {
    return { ok: false, error: `Pair with ${peer.alias || 'that computer'} again first. Its address can be changed once it's paired.` };
  }
  const others = annexPeers.listPeers()
    .filter((p) => p.fingerprint !== peer.fingerprint)
    .map((p) => ({ alias: p.alias, routes: savedLoopbackRoutes(p) }));
  const collision = routeCollision({ host: parsed.host, port }, ownListenerPorts(), others);
  if (collision) {
    appLog('core:annex-client', 'warn', 'Typed host refused: the local port is already in use for Annex', { meta: { fingerprint, kind: collision.kind, port } });
    return { ok: false, error: collisionError(collision, peer.alias) };
  }

  // Checked against the satellite as it is now; saved only if it's still that afterwards.
  const trust = annexPeers.trustOf(peer);
  try {
    const options = annexTls.createPinnedTlsClientOptions(annexIdentity.getOrCreateIdentity(), { certPem: peer.tlsCertificatePem, fingerprint: peer.tlsCertificateFingerprint });
    await annexTls.verifyPinnedEndpoint(parsed.host, port, options, ROUTE_CHECK_TIMEOUT_MS);
  } catch (err) { // telemetry-exempt: shown to the person, and nothing is saved
    appLog('core:annex-client', 'warn', 'Typed host not saved: checking it failed', { meta: { fingerprint, code: (err as { code?: string } | null)?.code } });
    return { ok: false, error: routeCheckError(err, peer.alias, parsed.host) };
  }
  // Persist the endpoint checked above, including an inferred port: later announcements can change
  // the default/per-host port while this probe awaits, or after the save, without changing trust.
  const verifiedAddress = formatAddress({ host: parsed.host, port });
  if (!annexPeers.commitVerifiedRoute(fingerprint, trust, verifiedAddress, parsed.host)) {
    appLog('core:annex-client', 'warn', 'Typed host not saved: the pairing changed while it was checked', { meta: { fingerprint } });
    return { ok: false, error: `${peer.alias || 'That computer'} changed while its address was checked. Nothing was changed. Try again.` };
  }
  abortControllerReads(fingerprint);
  appLog('core:annex-client', 'info', 'Typed host set for satellite', { meta: { fingerprint } });

  // Saved either way; connecting waits for Connect to satellites.
  if (!annexSettings.getSettings().enableClient) { broadcastSatellitesChanged(); return { ok: true }; }
  const current = satellites.get(fingerprint);
  if (!current) { connect(fingerprint); broadcastSatellitesChanged(); return { ok: true }; }
  // Checked to show the pinned certificate, so a stop for "showed a different certificate" can lift.
  if (current.halt === 'mismatch') { current.halt = null; current.needsPairing = false; current.mismatches = 0; current.ownListenerHits = 0; }
  if ((current.state === 'disconnected' || current.state === 'discovering') && !current.needsPairing) {
    // Try what was typed now: it's the first candidate unless discovery has an address.
    const candidates = candidatesFor(current);
    const index = candidates.findIndex((a) => a.source === 'typed');
    current.candidateIndex = index === -1 ? 0 : index;
    resetReconnect(current);
    useCandidate(current, candidates);
    if (current.host && current.mainPort) connectToSatellite(current);
  }
  broadcastSatellitesChanged();
  return { ok: true };
}

/** Where this machine is reaching (or last tried) a satellite, as `host:port`. */
export function satelliteAddress(fingerprint: string): string | undefined {
  const sat = satellites.get(fingerprint);
  return sat?.host && sat.mainPort ? formatAddress({ host: sat.host, port: sat.mainPort }) : undefined;
}

export function disconnect(fingerprint: string): void {
  pausedControllerReads.add(fingerprint.toLowerCase());
  abortControllerReads(fingerprint);
  const sat = satellites.get(fingerprint);
  if (sat) disconnectSatellite(sat);
  else annexControl.closeFor(fingerprint, 'out');
}

/**
 * Permanently forget a satellite: disconnect, remove peer, and clear from memory.
 * After this, the satellite must be re-paired to connect again.
 */
export function forgetSatellite(fingerprint: string): void {
  pausedControllerReads.add(fingerprint.toLowerCase());
  abortControllerReads(fingerprint);
  controllerReadObservations.delete(fingerprint.toLowerCase());
  appLog('core:annex-client', 'info', 'Forgetting satellite', { meta: { fingerprint } });
  // A network member is removed everywhere, not just here (#3061).
  membership.noteLocalRemoval(fingerprint);
  const sat = satellites.get(fingerprint);
  if (sat) {
    disconnectSatellite(sat);
    satellites.delete(fingerprint);
  }
  disposeMirrors(fingerprint);
  annexPeers.removePeer(fingerprint);
  networkChannel.closeFor(fingerprint);
  annexControl.closeFor(fingerprint, 'both', true);
  broadcastSatellitesChanged();
}

export function retry(fingerprint: string): void {
  pausedControllerReads.delete(fingerprint.toLowerCase());
  const sat = satellites.get(fingerprint);
  if (sat) sat.reverseStreamAttempt = undefined;
  annexControl.retryConnection(fingerprint);
  reconcileSatelliteStreams();
  // A paired satellite not seen since startup has no connection yet: start one.
  if (!sat) { connect(fingerprint); return; }
  if (sat.state === 'disconnected') {
    resetReconnect(sat);
    sat.needsPairing = false;
    sat.halt = null;
    if (sat.host && sat.mainPort) connectToSatellite(sat);
  }
}

/**
 * Send a message to a satellite's WebSocket.
 * Returns an object with `sent` status and optional error context.
 */
export function sendToSatellite(fingerprint: string, message: Record<string, unknown>): { sent: boolean; error?: string } {
  if (message.type === 'pty:reattach-shell') {
    const sessionId = (message.payload as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof sessionId === 'string') {
      const state = remoteStream(`${fingerprint}:${sessionId}`);
      if (state.reattaching) clearTimeout(state.reattaching.timer);
      const timer = setTimeout(() => { if (state.reattaching?.timer === timer) delete state.reattaching; }, 20_000);
      timer.unref();
      state.reattaching = { chunks: [], timer };
    }
  }
  const action = message.type === 'agent:spawn' ? 'spawn' : message.type === 'agent:wake' ? 'wake' : undefined;
  if (!action) return sendToSatelliteNow(fingerprint, message);
  // Remote spawn/wake: a root flow whose traceparent rides in the envelope as
  // `tc` (spec §7). The satellite continues it only if its own telemetry is on.
  return tel.flow('clubhouse.annex.remote_spawn', { attrs: [ATTR.annexRemoteAction(action)] }, () => {
    const tc = currentTraceparent();
    return sendToSatelliteNow(fingerprint, tc ? { ...message, tc } : message);
  }, { classify: (r) => (r.sent ? 'ok' : { error: r.error === 'not_connected' ? 'not_connected' : 'send_failed' }) });
}

function sendToSatelliteNow(fingerprint: string, message: Record<string, unknown>): { sent: boolean; error?: string } {
  const sat = satellites.get(fingerprint);
  if (!sat) {
    return { sent: false, error: 'not_connected' };
  }
  try {
    if (sat.ws?.readyState === WebSocket.OPEN) sat.ws.send(JSON.stringify(message));
    else {
      const stream = sat.stream;
      if (!stream || stream.via !== 'reverse' || !satelliteStreamCurrent(sat, stream)) return { sent: false, error: 'not_connected' };
      if (!isReverseClientFrame(message) || !stream.subscription?.send(message)) return { sent: false, error: 'not_allowed_over_reverse' };
    }
    return { sent: true };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    appLog('core:annex-client', 'warn', 'sendToSatellite: send failed', {
      meta: { fingerprint, error: errorMsg },
    });
    return { sent: false, error: `send_failed: ${errorMsg}` };
  }
}

function isReverseClientFrame(message: Record<string, unknown>): message is Record<string, unknown> & Parameters<annexControl.ControlSubscription['send']>[0] {
  return typeof message.type === 'string'
    && (message.payload === undefined || typeof message.payload === 'object' && message.payload !== null && !Array.isArray(message.payload))
    && (message.tc === undefined || typeof message.tc === 'string');
}

/**
 * Get the PTY output buffer for a remote agent.
 *
 * Uses a local headless terminal cache (seeded from the satellite on first
 * access, then updated with every pty:data event). This ensures instant
 * buffer restoration when switching tabs, even if the satellite is
 * temporarily unreachable.
 */
export async function requestPtyBuffer(fingerprint: string, agentId: string): Promise<string> {
  return (await getRemoteBufferSnapshot(fingerprint, agentId)).data;
}

/**
 * `requestPtyBuffer` with the seq the buffer includes, matching the `seq` on
 * forwarded `pty:data` events (#2324).
 */
export function requestPtyBufferSnapshot(fingerprint: string, agentId: string): Promise<RemoteBufferSnapshot> {
  return getRemoteBufferSnapshot(fingerprint, agentId);
}

/**
 * Whether a shell on a satellite is running a command (#4669). Anything short of
 * the host saying it isn't, an older host included, counts as running one.
 */
export async function requestShellBusy(fingerprint: string, sessionId: string): Promise<boolean> {
  try {
    const response = await requestSatelliteRaw(fingerprint, {
      method: 'GET', path: `/api/v1/agents/${encodeURIComponent(sessionId)}/shell-busy`, timeoutMs: 10_000, maxResponseBytes: 1024,
    });
    return response.status !== 200 || (JSON.parse(response.body.toString('utf8')) as { busy?: unknown } | null)?.busy !== false;
  } catch {
    // telemetry-exempt: unreachable or unreadable keeps the shell, as an unknown foreground process does.
    return true;
  }
}

/**
 * Fetch a file tree from a satellite project via HTTPS REST.
 */
export async function requestFileOperation<K extends RemoteFileRequest['op']>(fingerprint: string, projectId: string, request: RemoteFileRequest & { op: K }): Promise<RemoteFileResults[K]> {
  const response = await requestSatelliteRaw(fingerprint, {
    method: 'POST', path: `/api/v1/projects/${encodeURIComponent(projectId)}/files/operation`,
    body: JSON.stringify(request), headers: { 'content-type': 'application/json' },
    timeoutMs: 30_000, maxResponseBytes: 4 * 1024 * 1024,
  });
  if (response.status !== 200) {
    let code = 'file_operation_failed';
    try { code = JSON.parse(response.body.toString('utf8')).error ?? code; } catch { /* legacy refusal */ }
    throw new Error(response.status === 404 && code !== 'ENOENT' ? 'not_supported' : code);
  }
  return JSON.parse(response.body.toString('utf8')) as RemoteFileResults[K];
}

async function requestHumanActions<T>(fingerprint: string, route: string, intent?: RemoteActionIntent): Promise<T> {
  const response = await requestSatelliteRaw(fingerprint, { method: intent ? 'POST' : 'GET', path: `/api/v1/actions/${route}`,
    ...(intent && { body: JSON.stringify(intent), headers: { 'content-type': 'application/json' } }), timeoutMs: 30000, maxResponseBytes: 3 * 1024 * 1024 });
  if (response.status !== 200) {
    let code = response.status === 404 ? 'actions_not_supported_or_outcome_unknown' : 'actions_request_refused';
    try { const raw = JSON.parse(response.body.toString('utf8')); if (typeof raw.error === 'string' && /^[a-z_]{1,100}$/.test(raw.error)) code = raw.error; }
    catch { /* telemetry-exempt: no arbitrary host error body is exposed. */ }
    throw new Error(code);
  }
  return JSON.parse(response.body.toString('utf8')) as T;
}

async function marketplaceRequest<T>(fingerprint: string, route: string, body?: RemoteMarketplaceIntent): Promise<T> {
  const response = await requestSatelliteRaw(fingerprint, { method: body ? 'POST' : 'GET', path: `/api/v1/marketplace/${route}`, ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), timeoutMs: 30000, maxResponseBytes: 4 * 1024 * 1024 });
  if (response.status !== 200 && response.status !== 202) {
    let code = response.status === 404 ? 'marketplace_not_supported_or_outcome_unknown' : 'marketplace_request_refused';
    try { code = JSON.parse(response.body.toString('utf8')).error ?? code; } catch { /* telemetry-exempt: no remote error body is exposed. */ }
    throw new Error(code);
  }
  return JSON.parse(response.body.toString('utf8')) as T;
}
export const requestActionsCatalog = (host: string) => requestHumanActions<RemoteActionsCatalog>(host, 'catalog');
export const requestActionsAdmission = (host: string) => requestHumanActions<RemoteActionAdmission>(host, 'admission');
export const requestActionsHistory = (host: string, id: string) => requestHumanActions<RemoteActionHistory>(host, `history/${encodeURIComponent(id)}`);
export const submitActionsIntent = (host: string, intent: RemoteActionIntent) => requestHumanActions<RemoteActionReceipt>(host, 'operations', intent);
export const requestActionsOutcome = (host: string, operation: string) => requestHumanActions<RemoteActionReceipt>(host, `operations/${encodeURIComponent(operation)}`);
export const requestMarketplaceCatalog = (fingerprint: string) => marketplaceRequest<RemoteMarketplaceCatalog>(fingerprint, 'catalog');
export const requestMarketplaceSubmit = (fingerprint: string, intent: RemoteMarketplaceIntent) => marketplaceRequest<RemoteMarketplaceOperation>(fingerprint, 'operations', intent);
export const requestMarketplaceStatus = (fingerprint: string, operation: string) => marketplaceRequest<RemoteMarketplaceOperation>(fingerprint, `operations/${encodeURIComponent(operation)}`);

async function requestHelperSettingsRaw<T>(host: string, suffix = '', intent?: HelperSettingsIntent): Promise<T> {
  const response = await requestSatelliteRaw(host, { method: intent ? 'POST' : 'GET', path: `/api/v1/helper-settings${suffix}`,
    ...(intent && { body: JSON.stringify(intent), headers: { 'content-type': 'application/json' } }), timeoutMs: 30000, maxResponseBytes: 256 * 1024 });
  if (response.status !== 200) {
    let code = response.status === 404 ? 'helper_settings_not_supported_or_outcome_unknown' : 'helper_settings_request_refused';
    try { const body = JSON.parse(response.body.toString('utf8')); if (typeof body.error === 'string' && /^[a-z_]{1,100}$/.test(body.error)) code = body.error; }
    catch { /* telemetry-exempt: no arbitrary host error is exposed. */ }
    throw new Error(code);
  }
  return JSON.parse(response.body.toString('utf8')) as T;
}
export const requestHelperSettings = (host: string) => requestHelperSettingsRaw<RemoteHelperSettings>(host);
export const requestHelperSettingsAdmission = (host: string) => requestHelperSettingsRaw<HelperSettingsAdmission>(host, '/admission');
export const submitHelperSettingsIntent = (host: string, intent: HelperSettingsIntent) => requestHelperSettingsRaw<HelperSettingsReceipt>(host, '/operations', intent);
export const requestHelperSettingsOutcome = (host: string, operation: string) => requestHelperSettingsRaw<HelperSettingsReceipt>(host, `/operations/${encodeURIComponent(operation)}`);

export function requestFileTree(fingerprint: string, projectId: string, options?: { path?: string; depth?: number; includeHidden?: boolean }): Promise<unknown[]> {
  const params = new URLSearchParams();
  if (options?.path) params.set('path', options.path);
  if (options?.depth !== undefined) params.set('depth', String(options.depth));
  if (options?.includeHidden) params.set('includeHidden', 'true');
  const qs = params.toString() ? `?${params.toString()}` : '';
  return requestSatelliteRaw(fingerprint, { method: 'GET', path: `/api/v1/projects/${encodeURIComponent(projectId)}/files/tree${qs}`, timeoutMs: 10_000, maxResponseBytes: 4 * 1024 * 1024 }).then(response => {
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    const value: unknown = JSON.parse(response.body.toString('utf8'));
    if (!Array.isArray(value)) throw new Error('invalid_tree');
    return value;
  });
}

/**
 * The existing whole-text read contract, including peers without file operations.
 * Editors that need chunk/version/root binding use requestFileOperation instead.
 */
export function requestFileRead(fingerprint: string, projectId: string, path: string): Promise<string> {
  return requestSatelliteRaw(fingerprint, {
    method: 'GET', path: `/api/v1/projects/${encodeURIComponent(projectId)}/files/read?path=${encodeURIComponent(path)}`,
    timeoutMs: 10_000, maxResponseBytes: ANNEX_FILE_LIMITS.reviewBytes,
  }).then((response) => {
    if (response.status !== 200) {
      let code = `HTTP ${response.status}`;
      try {
        const error: unknown = JSON.parse(response.body.toString('utf8'));
        if (error && typeof error === 'object' && 'error' in error && typeof error.error === 'string') code = error.error;
      } catch { /* A legacy refusal need not be JSON; preserve the HTTP failure. */ }
      throw new Error(code);
    }
    return response.body.toString('utf8');
  });
}

/**
 * Fetch group project bulletin digest from a satellite via HTTPS REST.
 */
export function requestBulletinDigest(fingerprint: string, groupProjectId: string, since?: DigestSince): Promise<unknown[]> {
  const sat = satellites.get(fingerprint);
  const params = new URLSearchParams();
  // A satellite predating per-channel read state ignores `sinceChannels` and
  // answers with no cutoff — everything unread, the pre-#1555 behaviour —
  // rather than erroring. That is the compatibility story for this endpoint.
  const encoded = encodeDigestSince(since);
  if (encoded.oversized) {
    appLog('core:annex-client', 'warn', 'Per-channel read map too large for digest request; requesting without a cutoff', {
      meta: { fingerprint, groupProjectId, channels: Object.keys(since as Record<string, string>).length },
    });
  }
  for (const [key, value] of Object.entries(encoded.params)) params.set(key, value);
  const qs = params.toString() ? `?${params.toString()}` : '';
  if (!sat || sat.state !== 'connected') {
    return reverseControllerReadReady(fingerprint)
      ? requestReverseArray(fingerprint, `/api/v1/group-projects/${encodeURIComponent(groupProjectId)}/bulletin/digest${qs}`, 'Bulletin digest')
      : Promise.resolve([]);
  }
  const tlsOptions = pinnedTlsOptionsFor(sat.fingerprint);

  return new Promise<unknown[]>((resolve) => {
    const url = satelliteUrl(sat, `/api/v1/group-projects/${encodeURIComponent(groupProjectId)}/bulletin/digest${qs}`);
    const req = https.get(url, { ...tlsOptions, timeout: 10000 }, (res) => {
      if (res.statusCode !== 200) { drainRefusal(sat, res); resolve([]); return; }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8'))); }
        catch (err) {
          appLog('core:annex-client', 'warn', 'Bulletin digest response JSON parse failed', { meta: { fingerprint, error: String(err) } });
          resolve([]);
        }
      });
    });
    req.on('error', (err) => {
      appLog('core:annex-client', 'warn', 'Bulletin digest request failed', { meta: { fingerprint, error: err.message } });
      resolve([]);
    });
    req.on('timeout', () => { req.destroy(); resolve([]); });
  });
}

/**
 * Fetch group project bulletin topic messages from a satellite via HTTPS REST.
 */
export function requestBulletinTopicMessages(fingerprint: string, groupProjectId: string, topic: string, since?: string, limit?: number): Promise<unknown[]> {
  const sat = satellites.get(fingerprint);
  const params = new URLSearchParams();
  if (since) params.set('since', since);
  if (limit !== undefined) params.set('limit', String(limit));
  const qs = params.toString() ? `?${params.toString()}` : '';
  if (!sat || sat.state !== 'connected') {
    return reverseControllerReadReady(fingerprint)
      ? requestReverseArray(fingerprint, `/api/v1/group-projects/${encodeURIComponent(groupProjectId)}/bulletin/topics/${encodeURIComponent(topic)}${qs}`, 'Bulletin topic messages')
      : Promise.resolve([]);
  }
  const tlsOptions = pinnedTlsOptionsFor(sat.fingerprint);

  return new Promise<unknown[]>((resolve) => {
    const url = satelliteUrl(sat, `/api/v1/group-projects/${encodeURIComponent(groupProjectId)}/bulletin/topics/${encodeURIComponent(topic)}${qs}`);
    const req = https.get(url, { ...tlsOptions, timeout: 10000 }, (res) => {
      if (res.statusCode !== 200) { drainRefusal(sat, res); resolve([]); return; }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8'))); }
        catch (err) {
          appLog('core:annex-client', 'warn', 'Bulletin topic messages response JSON parse failed', { meta: { fingerprint, error: String(err) } });
          resolve([]);
        }
      });
    });
    req.on('error', (err) => {
      appLog('core:annex-client', 'warn', 'Bulletin topic messages request failed', { meta: { fingerprint, error: err.message } });
      resolve([]);
    });
    req.on('timeout', () => { req.destroy(); resolve([]); });
  });
}

/**
 * Fetch a single group project from a satellite via HTTPS REST.
 */
export function requestGroupProjectGet(fingerprint: string, groupProjectId: string): Promise<unknown> {
  return satelliteHttpsRequest(fingerprint, 'GET', `/api/v1/group-projects/${encodeURIComponent(groupProjectId)}`);
}

/**
 * Update a group project on a satellite via HTTPS REST (PATCH).
 */
export function requestGroupProjectUpdate(
  fingerprint: string,
  groupProjectId: string,
  fields: { name?: string; description?: string; instructions?: string; metadata?: Record<string, unknown> },
): Promise<unknown> {
  return satelliteHttpsRequest(fingerprint, 'PATCH', `/api/v1/group-projects/${encodeURIComponent(groupProjectId)}`, fields);
}

/**
 * Fetch all bulletin messages from a satellite group project via HTTPS REST.
 */
export function requestBulletinAllMessages(
  fingerprint: string,
  groupProjectId: string,
  since?: string,
  limit?: number,
): Promise<unknown[]> {
  const params = new URLSearchParams();
  if (since) params.set('since', since);
  if (limit !== undefined) params.set('limit', String(limit));
  const qs = params.toString() ? `?${params.toString()}` : '';

  const sat = satellites.get(fingerprint);
  if (!sat || sat.state !== 'connected') {
    return reverseControllerReadReady(fingerprint)
      ? requestReverseArray(fingerprint, `/api/v1/group-projects/${encodeURIComponent(groupProjectId)}/bulletin/messages${qs}`, 'Bulletin messages')
      : Promise.resolve([]);
  }

  const tlsOptions = pinnedTlsOptionsFor(sat.fingerprint);

  return new Promise<unknown[]>((resolve) => {
    const url = satelliteUrl(sat, `/api/v1/group-projects/${encodeURIComponent(groupProjectId)}/bulletin/messages${qs}`);
    const req = https.get(url, { ...tlsOptions, timeout: 10000 }, (res) => {
      if (res.statusCode !== 200) { drainRefusal(sat, res); resolve([]); return; }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8'))); }
        catch (err) {
          appLog('core:annex-client', 'warn', 'Bulletin all-messages response JSON parse failed', { meta: { fingerprint, error: String(err) } });
          resolve([]);
        }
      });
    });
    req.on('error', (err) => {
      appLog('core:annex-client', 'warn', 'Bulletin all-messages request failed', { meta: { fingerprint, error: err.message } });
      resolve([]);
    });
    req.on('timeout', () => { req.destroy(); resolve([]); });
  });
}

async function requestReverseArray(fingerprint: string, path: string, label: string): Promise<unknown[]> {
  try {
    const response = await requestSatelliteRaw(fingerprint, { method: 'GET', path, timeoutMs: 10_000 });
    if (response.status !== 200) return [];
    return JSON.parse(response.body.toString('utf8'));
  } catch (error) {
    // telemetry-exempt: locally logged; the existing array adapter exposes only an empty result.
    appLog('core:annex-client', 'warn', `${label} request failed`, { meta: { fingerprint, error: String(error) } });
    return [];
  }
}

/**
 * Post a bulletin message to a satellite group project via HTTPS REST.
 */
export function requestBulletinPostMessage(
  fingerprint: string,
  groupProjectId: string,
  sender: string,
  topic: string,
  body: string,
): Promise<unknown> {
  return satelliteHttpsRequest(
    fingerprint,
    'POST',
    `/api/v1/group-projects/${encodeURIComponent(groupProjectId)}/bulletin/messages`,
    { sender, topic, body },
  );
}

/**
 * @deprecated Compatibility shim: posts to an inbox or general through HTTPS REST.
 */
export function requestShoulderTap(
  fingerprint: string,
  groupProjectId: string,
  targetAgentId: string | null,
  message: string,
  sender?: string,
): Promise<unknown> {
  return satelliteHttpsRequest(
    fingerprint,
    'POST',
    `/api/v1/group-projects/${encodeURIComponent(groupProjectId)}/shoulder-tap`,
    { targetAgentId, message, sender: sender || 'remote' },
  );
}

/**
 * Delete a specific message from a satellite's group project bulletin board.
 */
export function requestDeleteMessage(
  fingerprint: string,
  groupProjectId: string,
  topic: string,
  messageId: string,
): Promise<unknown> {
  return satelliteHttpsRequest(
    fingerprint,
    'DELETE',
    `/api/v1/group-projects/${encodeURIComponent(groupProjectId)}/bulletin/topics/${encodeURIComponent(topic)}/messages/${encodeURIComponent(messageId)}`,
  );
}

/**
 * Delete an entire topic from a satellite's group project bulletin board.
 */
export function requestDeleteTopic(
  fingerprint: string,
  groupProjectId: string,
  topic: string,
): Promise<unknown> {
  return satelliteHttpsRequest(
    fingerprint,
    'DELETE',
    `/api/v1/group-projects/${encodeURIComponent(groupProjectId)}/bulletin/topics/${encodeURIComponent(topic)}`,
  );
}

/**
 * Set topic protection on a satellite's group project bulletin board.
 */
export function requestSetTopicProtection(
  fingerprint: string,
  groupProjectId: string,
  topic: string,
  isProtected: boolean,
): Promise<unknown> {
  return satelliteHttpsRequest(
    fingerprint,
    'PATCH',
    `/api/v1/group-projects/${encodeURIComponent(groupProjectId)}/bulletin/topics/${encodeURIComponent(topic)}/protection`,
    { isProtected },
  );
}

/** Only a human main window's original selected-host role view can authorize its click. */
const groupRoleViews = new Map<string, { transport: SatelliteRequestLease; expires: number }>();
const roleViewKey = (window: GroupBoardWindowScope, host: string, id: string, revision: string) => JSON.stringify([window.nonce, host.toLowerCase(), id, revision]);
function groupRoleCurrent(window: GroupBoardWindowScope, transport: SatelliteRequestLease) {
  window.current();
  if (window.signal.aborted || !satelliteRequestCurrent(transport)) throw new Error('group_roles_authorization_revoked');
}
export async function requestGroupProjectRoles(fingerprint: string, groupProjectId: string, window: GroupBoardWindowScope): Promise<HumanGroupRolesView> {
  const transport = groupBoardTransport(fingerprint); groupRoleCurrent(window, transport);
  const result = await hostOperationRequest(fingerprint, 'group_roles', `group-projects/${encodeURIComponent(groupProjectId)}/roles`, HUMAN_GROUP_ROLES_LIMITS.responseBytes, undefined, window);
  groupRoleCurrent(window, transport);
  if (!isHumanGroupRolesView(result, groupProjectId)) throw new Error('group_roles_host_unsupported');
  for (const [key, value] of groupRoleViews) if (value.expires <= Date.now() || !satelliteRequestCurrent(value.transport)) groupRoleViews.delete(key);
  if (groupRoleViews.size >= 64 && !groupRoleViews.has(roleViewKey(window, fingerprint, groupProjectId, result.revision))) throw new Error('group_roles_busy');
  groupRoleViews.set(roleViewKey(window, fingerprint, groupProjectId, result.revision), { transport, expires: Date.now() + 300_000 });
  return result;
}
export async function requestGroupProjectSetRole(fingerprint: string, groupProjectId: string, agentId: string, role: 'lead' | 'admin', mode: 'allow' | 'ask' | 'off', revision: string, window: GroupBoardWindowScope): Promise<HumanGroupRolesView> {
  const change: HumanGroupRoleChange = { version: 1, operation: randomUUID(), groupProjectId, agentId, role, mode, revision };
  if (!isHumanGroupRoleChange(change)) throw new Error('group_roles_invalid');
  const key = roleViewKey(window, fingerprint, groupProjectId, revision), original = groupRoleViews.get(key);
  if (!original || original.expires <= Date.now()) throw new Error('group_roles_stale');
  groupRoleCurrent(window, original.transport); groupRoleViews.delete(key);
  const path = `group-projects/${encodeURIComponent(groupProjectId)}/roles`;
  const request = async (route: string, body?: unknown) => {
    groupRoleCurrent(window, original.transport);
    const result = await hostOperationRequest(fingerprint, 'group_roles', route, HUMAN_GROUP_ROLES_LIMITS.responseBytes, body, window);
    groupRoleCurrent(window, original.transport); return result;
  };
  const result = await finishHumanGroupRoleChange(change, () => request(path, change), () => request(`${path}/operations/${change.operation}`), () => request(path));
  groupRoleCurrent(window, original.transport);
  groupRoleViews.set(roleViewKey(window, fingerprint, groupProjectId, result.revision), original);
  return result;
}

// ---------------------------------------------------------------------------
// Reviewed group board trim and clear (#3999). A human window reads the host's board view, the host
// previews exactly what would go, one submit applies it, and a lost reply is recovered by GET only.
// Each step is bound to the original window and the original authenticated transport.
// ---------------------------------------------------------------------------
/** Main-only physical window witness. The nonce is never accepted from a renderer or sent to a host. */
export type GroupBoardWindowScope = InstructionDocumentScope;
interface GroupBoardLease { host: string; target: GroupBoardTarget; token: string; window: string; transport: SatelliteRequestLease; expires: number; used: boolean; statusExpires: number }
const groupBoardLeases = new Map<string, GroupBoardLease>();
const groupBoardProofKey = randomBytes(32);
const groupBoardTransportIdentities = new WeakMap<SatelliteConnectionInternal, string>();
let groupBoardPending = 0;
function groupBoardTransport(host: string): SatelliteRequestLease {
  const fingerprint = host.toLowerCase(), satellite = satelliteFor(fingerprint);
  const via = directSatelliteReady(fingerprint) ? 'direct' : reverseControllerReadReady(fingerprint) ? 'reverse' : undefined;
  if (!via) throw new Error('group_board_transport_retired');
  const lease: SatelliteRequestLease = { fingerprint, via, trust: controllerReadTrust(fingerprint), satellite,
    connectionEpoch: satellite ? connectionEpochs.get(satellite.id) ?? 0 : 0, linkEpoch: annexControl.getAcceptedLinkEpoch(fingerprint), controller: new AbortController() };
  if (!satelliteRequestCurrent(lease)) throw new Error('group_board_transport_retired');
  return lease;
}
function groupBoardReadProof(lease: SatelliteRequestLease, window: GroupBoardWindowScope, target: GroupBoardTarget, revision: string): string {
  window.current();
  if (window.signal.aborted || !satelliteRequestCurrent(lease)) throw new Error('group_board_transport_retired');
  let identity: string | undefined;
  if (lease.satellite) {
    identity = groupBoardTransportIdentities.get(lease.satellite);
    if (!identity) { identity = randomBytes(16).toString('hex'); groupBoardTransportIdentities.set(lease.satellite, identity); }
  }
  return createHmac('sha256', groupBoardProofKey).update(JSON.stringify([lease.fingerprint, lease.via, lease.trust, identity,
    lease.connectionEpoch, lease.via === 'reverse' ? lease.linkEpoch : 0, window.nonce, target.groupProjectId, revision])).digest('hex');
}
function groupBoardWindowCurrent(window: GroupBoardWindowScope): boolean {
  try { window.current(); return !window.signal.aborted; }
  catch {
    // telemetry-exempt: a retired window; never log its private nonce.
    return false;
  }
}
/** A host that predates this route answers an unknown path with 404; say so instead of guessing an outcome. */
async function groupBoardHostRequest(host: string, route: string, window: GroupBoardWindowScope, body?: unknown, legacyRefusal = true): Promise<unknown> {
  try { return await hostOperationRequest(host, GROUP_BOARD_ERROR_PREFIX, route, GROUP_BOARD_LIMITS.responseBytes, body, window); }
  catch (error) {
    if (legacyRefusal && error instanceof Error && error.message === `${GROUP_BOARD_ERROR_PREFIX}_not_supported_or_outcome_unknown`) throw new Error('group_board_host_unsupported');
    throw error;
  }
}
export async function requestGroupBoard(host: string, target: GroupBoardTarget, window: GroupBoardWindowScope): Promise<LocalGroupBoardView> {
  if (!isGroupBoardTarget(target)) throw new Error('group_board_invalid');
  const lease = groupBoardTransport(host); window.current();
  const result = await groupBoardHostRequest(host, `group-projects/${encodeURIComponent(target.groupProjectId)}/board-retention`, window);
  if (!isGroupBoardView(result, target)) throw new Error('group_board_invalid_response');
  return { ...result, readProof: groupBoardReadProof(lease, window, target, result.revision) };
}
export async function reviewGroupBoard(host: string, change: LocalGroupBoardChange, window: GroupBoardWindowScope): Promise<GroupBoardAdmission> {
  const { readProof, ...raw } = change;
  if (!isGroupBoardChange(raw) || typeof readProof !== 'string' || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('group_board_invalid');
  for (const [id, record] of groupBoardLeases) if ((record.used ? record.statusExpires : record.expires) <= performance.now()) groupBoardLeases.delete(id);
  if (groupBoardLeases.size + groupBoardPending >= HOST_OPERATION_LIMITS.records) throw new Error('group_board_busy');
  const lease = groupBoardTransport(host);
  // The review must come from the same window over the same transport that read this revision.
  if (!timingSafeEqual(Buffer.from(readProof, 'hex'), Buffer.from(groupBoardReadProof(lease, window, raw.target, raw.revision), 'hex'))) throw new Error('group_board_read_retired');
  const { target, ...body } = raw;
  const expires = performance.now() + HOST_OPERATION_LIMITS.admissionMs;
  groupBoardPending++;
  try {
    const result = await groupBoardHostRequest(host, `group-projects/${encodeURIComponent(target.groupProjectId)}/board-retention/reviews`, window, body);
    if (!isGroupBoardAdmission(result, raw)) throw new Error('group_board_invalid_response');
    if (!satelliteRequestCurrent(lease) || !groupBoardWindowCurrent(window)) throw new Error('group_board_transport_retired');
    groupBoardLeases.set(result.operation, { host: lease.fingerprint, target: structuredClone(target), token: result.admission, window: window.nonce,
      transport: lease, expires, used: false, statusExpires: expires });
    return result;
  } finally { groupBoardPending--; }
}
function groupBoardLeaseFor(host: string, target: GroupBoardTarget, operation: string, window: GroupBoardWindowScope): GroupBoardLease {
  const lease = groupBoardLeases.get(operation);
  if (!lease || lease.host !== host.toLowerCase() || !sameGroupBoardTarget(lease.target, target) || lease.window !== window.nonce
    || !groupBoardWindowCurrent(window) || !satelliteRequestCurrent(lease.transport)) throw new Error('group_board_transport_retired');
  return lease;
}
export async function submitGroupBoard(host: string, target: GroupBoardTarget, commit: { operation: string; admission: string }, window: GroupBoardWindowScope): Promise<GroupBoardReceipt> {
  const lease = groupBoardLeaseFor(host, target, commit.operation, window);
  if (lease.used || lease.token !== commit.admission || lease.expires <= performance.now()) throw new Error('group_board_transport_retired');
  lease.used = true; // Even a lost result permits only a GET, never a second POST from this admission.
  lease.statusExpires = performance.now() + HOST_OPERATION_LIMITS.receiptMs;
  const result = await groupBoardHostRequest(host, 'group-board/operations', window, { operation: commit.operation, admission: commit.admission }, false);
  if (!isGroupBoardReceipt(result, target, commit.operation)) throw new Error('group_board_invalid_response');
  return result;
}
export async function requestGroupBoardOutcome(host: string, target: GroupBoardTarget, operation: string, window: GroupBoardWindowScope): Promise<GroupBoardReceipt> {
  const lease = groupBoardLeaseFor(host, target, operation, window);
  if (!lease.used || lease.statusExpires <= performance.now()) throw new Error('group_board_transport_retired');
  const result = await groupBoardHostRequest(host, `group-board/operations/${encodeURIComponent(operation)}`, window, undefined, false);
  if (!satelliteRequestCurrent(lease.transport) || !isGroupBoardReceipt(result, target, operation)) throw new Error('group_board_invalid_response');
  return result;
}

/**
 * Read-only scope preview of a group project on the paired computer that holds it (#3999). A GET from the
 * original human window over the original transport; the host runs its own preview and changes nothing.
 */
export async function requestGroupScopePreview(host: string, target: GroupScopeTarget, scope: GroupProjectScope, window: GroupBoardWindowScope): Promise<GroupScopePreview> {
  if (!isGroupScopeTarget(target) || !isGroupScopeValue(scope)) throw new Error('group_scope_invalid');
  // The host refuses a longer query; say so here without sending it.
  const query = encodeGroupScopeQuery(scope);
  if (query.length > GROUP_SCOPE_LIMITS.queryChars) throw new Error('group_scope_invalid');
  const lease = groupBoardTransport(host); window.current();
  let result: unknown;
  try {
    result = await hostOperationRequest(host, GROUP_SCOPE_ERROR_PREFIX,
      `group-projects/${encodeURIComponent(target.groupProjectId)}/scope-preview?${query}`, GROUP_SCOPE_LIMITS.responseBytes, undefined, window);
  } catch (error) {
    // A host that predates this route answers 404: a read changed nothing there, so say it needs an update.
    if (error instanceof Error && error.message === `${GROUP_SCOPE_ERROR_PREFIX}_not_supported_or_outcome_unknown`) throw new Error('group_scope_host_unsupported');
    throw error;
  }
  if (!satelliteRequestCurrent(lease) || !groupBoardWindowCurrent(window)) throw new Error('group_scope_transport_retired');
  if (!isGroupScopePreview(result, target, scope)) throw new Error('group_scope_invalid_response');
  return result;
}

// Private, bounded leases for scope APPLY. Kept separately from #4136 and
// from board admissions; a feature can never consume another feature's token.
interface GroupScopeApplyLease extends GroupBoardLease { summary: GroupScopeApplySummary }
const groupScopeApplyLeases = new Map<string, GroupScopeApplyLease>();
let groupScopeApplyPending = 0;
async function scopeApplyRequest(host: string, route: string, window: GroupBoardWindowScope, body?: unknown, reading = false): Promise<unknown> {
  try { return await hostOperationRequest(host, SCOPE_APPLY_PREFIX, route, SCOPE_APPLY_LIMITS.responseBytes, body, window); }
  catch (error) {
    if (reading && error instanceof Error && error.message === `${SCOPE_APPLY_PREFIX}_not_supported_or_outcome_unknown`) throw new Error(`${SCOPE_APPLY_PREFIX}_host_unsupported`);
    throw error;
  }
}
export async function requestGroupScopeApply(host: string, target: GroupScopeTarget, scope: GroupProjectScope, window: GroupBoardWindowScope): Promise<LocalGroupScopeApplyView> {
  if (!isGroupScopeTarget(target) || !isGroupScopeValue(scope)) throw new Error(`${SCOPE_APPLY_PREFIX}_invalid`);
  const query = encodeGroupScopeQuery(scope);
  if (query.length > SCOPE_APPLY_LIMITS.queryChars) throw new Error(`${SCOPE_APPLY_PREFIX}_invalid`);
  const transport = groupBoardTransport(host); window.current();
  const result = await scopeApplyRequest(host, `group-projects/${encodeURIComponent(target.groupProjectId)}/scope-change?${query}`, window, undefined, true);
  if (!isGroupScopeApplyView(result, target, scope)) throw new Error(`${SCOPE_APPLY_PREFIX}_invalid_response`);
  return { ...result, readProof: groupBoardReadProof(transport, window, target, result.revision) };
}
export async function reviewGroupScopeApply(host: string, change: LocalGroupScopeApplyChange, window: GroupBoardWindowScope): Promise<GroupScopeApplyAdmission> {
  const { readProof, ...raw } = change;
  if (!isGroupScopeApplyChange(raw) || typeof readProof !== 'string' || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error(`${SCOPE_APPLY_PREFIX}_invalid`);
  for (const [id, entry] of groupScopeApplyLeases) if ((entry.used ? entry.statusExpires : entry.expires) <= performance.now()) groupScopeApplyLeases.delete(id);
  if (groupScopeApplyLeases.size + groupScopeApplyPending >= HOST_OPERATION_LIMITS.records) throw new Error(`${SCOPE_APPLY_PREFIX}_busy`);
  const transport = groupBoardTransport(host);
  if (!timingSafeEqual(Buffer.from(readProof, 'hex'), Buffer.from(groupBoardReadProof(transport, window, raw.target, raw.revision), 'hex'))) throw new Error(`${SCOPE_APPLY_PREFIX}_read_retired`);
  const { target, ...body } = raw, expires = performance.now() + HOST_OPERATION_LIMITS.admissionMs;
  groupScopeApplyPending++;
  try {
    const result = await scopeApplyRequest(host, `group-projects/${encodeURIComponent(target.groupProjectId)}/scope-change/reviews`, window, body);
    if (!isGroupScopeApplyAdmission(result, raw)) throw new Error(`${SCOPE_APPLY_PREFIX}_invalid_response`);
    if (!satelliteRequestCurrent(transport) || !groupBoardWindowCurrent(window)) throw new Error(`${SCOPE_APPLY_PREFIX}_transport_retired`);
    groupScopeApplyLeases.set(result.operation, { host: transport.fingerprint, target: structuredClone(target), token: result.admission, window: window.nonce,
      transport, expires, used: false, statusExpires: expires, summary: structuredClone(result.summary) });
    return result;
  } finally { groupScopeApplyPending--; }
}
function scopeApplyLease(host: string, target: GroupScopeTarget, operation: string, window: GroupBoardWindowScope): GroupScopeApplyLease {
  const entry = groupScopeApplyLeases.get(operation);
  if (!entry || entry.host !== host.toLowerCase() || !sameGroupBoardTarget(entry.target, target) || entry.window !== window.nonce
    || !groupBoardWindowCurrent(window) || !satelliteRequestCurrent(entry.transport)) throw new Error(`${SCOPE_APPLY_PREFIX}_transport_retired`);
  return entry;
}
export async function submitGroupScopeApply(host: string, target: GroupScopeTarget, commit: { operation: string; admission: string }, window: GroupBoardWindowScope): Promise<GroupScopeApplyReceipt> {
  const entry = scopeApplyLease(host, target, commit.operation, window);
  if (entry.used || entry.token !== commit.admission || entry.expires <= performance.now()) throw new Error(`${SCOPE_APPLY_PREFIX}_transport_retired`);
  entry.used = true; entry.statusExpires = performance.now() + HOST_OPERATION_LIMITS.receiptMs;
  // Lookup is already retained, and the original admission is consumed BEFORE
  // the only POST. A lost/uncertain response permits only owner status GETs.
  const result = await scopeApplyRequest(host, 'group-scope/operations', window, { operation: commit.operation, admission: commit.admission });
  if (!satelliteRequestCurrent(entry.transport) || !isGroupScopeApplyReceipt(result, target, commit.operation, entry.summary)) throw new Error(`${SCOPE_APPLY_PREFIX}_invalid_response`);
  return result;
}
export async function requestGroupScopeApplyOutcome(host: string, target: GroupScopeTarget, operation: string, window: GroupBoardWindowScope): Promise<GroupScopeApplyReceipt> {
  const entry = scopeApplyLease(host, target, operation, window);
  if (!entry.used || entry.statusExpires <= performance.now()) throw new Error(`${SCOPE_APPLY_PREFIX}_transport_retired`);
  const result = await scopeApplyRequest(host, `group-scope/operations/${encodeURIComponent(operation)}`, window);
  if (!satelliteRequestCurrent(entry.transport) || !isGroupScopeApplyReceipt(result, target, operation, entry.summary)) throw new Error(`${SCOPE_APPLY_PREFIX}_invalid_response`);
  return result;
}

// Private deletion admissions are separate from every other operation family.
interface GroupDeleteLease extends GroupBoardLease { summary: GroupDeleteSummary }
const groupDeleteLeases = new Map<string, GroupDeleteLease>();
let groupDeletePending = 0;
async function groupDeleteRequest(host: string, route: string, window: GroupBoardWindowScope, body?: unknown, reading = false): Promise<unknown> {
  try { return await hostOperationRequest(host, DELETE_PREFIX, route, DELETE_LIMITS.responseBytes, body, window); }
  catch (error) {
    if (reading && error instanceof Error && error.message === `${DELETE_PREFIX}_not_supported_or_outcome_unknown`) throw new Error(`${DELETE_PREFIX}_host_unsupported`);
    throw error;
  }
}
export async function requestGroupDelete(host: string, target: GroupScopeTarget, window: GroupBoardWindowScope): Promise<LocalGroupDeleteView> {
  if (!isGroupScopeTarget(target)) throw new Error(`${DELETE_PREFIX}_invalid`);
  const transport = groupBoardTransport(host); window.current();
  const result = await groupDeleteRequest(host, `group-projects/${encodeURIComponent(target.groupProjectId)}/delete-impact`, window, undefined, true);
  if (!isGroupDeleteView(result, target)) throw new Error(`${DELETE_PREFIX}_invalid_response`);
  return { ...result, readProof: groupBoardReadProof(transport, window, target, result.revision) };
}
export async function reviewGroupDelete(host: string, change: LocalGroupDeleteChange, window: GroupBoardWindowScope): Promise<GroupDeleteAdmission> {
  const { readProof, ...raw } = change;
  if (!isGroupDeleteChange(raw) || typeof readProof !== 'string' || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error(`${DELETE_PREFIX}_invalid`);
  for (const [id, entry] of groupDeleteLeases) if ((entry.used ? entry.statusExpires : entry.expires) <= performance.now()) groupDeleteLeases.delete(id);
  if (groupDeleteLeases.size + groupDeletePending >= HOST_OPERATION_LIMITS.records) throw new Error(`${DELETE_PREFIX}_busy`);
  const transport = groupBoardTransport(host);
  if (!timingSafeEqual(Buffer.from(readProof, 'hex'), Buffer.from(groupBoardReadProof(transport, window, raw.target, raw.revision), 'hex'))) throw new Error(`${DELETE_PREFIX}_read_retired`);
  const { target, ...body } = raw, expires = performance.now() + HOST_OPERATION_LIMITS.admissionMs;
  groupDeletePending++;
  try {
    const result = await groupDeleteRequest(host, `group-projects/${encodeURIComponent(target.groupProjectId)}/delete-impact/reviews`, window, body);
    if (!isGroupDeleteAdmission(result, raw)) throw new Error(`${DELETE_PREFIX}_invalid_response`);
    if (!satelliteRequestCurrent(transport) || !groupBoardWindowCurrent(window)) throw new Error(`${DELETE_PREFIX}_transport_retired`);
    groupDeleteLeases.set(result.operation, { host: transport.fingerprint, target: structuredClone(target), token: result.admission, window: window.nonce,
      transport, expires, used: false, statusExpires: expires, summary: structuredClone(result.summary) });
    return result;
  } finally { groupDeletePending--; }
}
function groupDeleteLease(host: string, target: GroupScopeTarget, operation: string, window: GroupBoardWindowScope): GroupDeleteLease {
  const entry = groupDeleteLeases.get(operation);
  if (!entry || entry.host !== host.toLowerCase() || !sameGroupBoardTarget(entry.target, target) || entry.window !== window.nonce
    || !groupBoardWindowCurrent(window) || !satelliteRequestCurrent(entry.transport)) throw new Error(`${DELETE_PREFIX}_transport_retired`);
  return entry;
}
export async function submitGroupDelete(host: string, target: GroupScopeTarget, commit: { operation: string; admission: string }, window: GroupBoardWindowScope): Promise<GroupDeleteReceipt> {
  const entry = groupDeleteLease(host, target, commit.operation, window);
  if (entry.used || entry.token !== commit.admission || entry.expires <= performance.now()) throw new Error(`${DELETE_PREFIX}_transport_retired`);
  entry.used = true; entry.statusExpires = performance.now() + HOST_OPERATION_LIMITS.receiptMs;
  // Lookup is already retained, and the original admission is consumed BEFORE
  // the only POST. A lost/uncertain response permits only owner status GETs.
  const result = await groupDeleteRequest(host, 'group-delete/operations', window, { operation: commit.operation, admission: commit.admission });
  if (!satelliteRequestCurrent(entry.transport) || !isGroupDeleteReceipt(result, target, commit.operation, entry.summary)) throw new Error(`${DELETE_PREFIX}_invalid_response`);
  return result;
}
export async function requestGroupDeleteOutcome(host: string, target: GroupScopeTarget, operation: string, window: GroupBoardWindowScope): Promise<GroupDeleteReceipt> {
  const entry = groupDeleteLease(host, target, operation, window);
  if (!entry.used || entry.statusExpires <= performance.now()) throw new Error(`${DELETE_PREFIX}_transport_retired`);
  const result = await groupDeleteRequest(host, `group-delete/operations/${encodeURIComponent(operation)}`, window);
  if (!satelliteRequestCurrent(entry.transport) || !isGroupDeleteReceipt(result, target, operation, entry.summary)) throw new Error(`${DELETE_PREFIX}_invalid_response`);
  return result;
}

export function requestGroupProjectSetPolling(
  fingerprint: string,
  groupProjectId: string,
  enabled: boolean,
): Promise<unknown> {
  return satelliteHttpsRequest(
    fingerprint,
    'POST',
    `/api/v1/group-projects/${encodeURIComponent(groupProjectId)}/polling`,
    { enabled },
  );
}

/**
 * Inject a message into an agent's PTY on a satellite (with proper chunked paste).
 */
export function requestInjectMessage(
  fingerprint: string,
  agentId: string,
  message: string,
): Promise<unknown> {
  return satelliteHttpsRequest(
    fingerprint,
    'POST',
    '/api/v1/inject-message',
    { agentId, message },
  );
}

export function getDiscoveredServices(): DiscoveredService[] {
  return Array.from(discoveredServices.values());
}

// ---------------------------------------------------------------------------
// Generic HTTPS request helper for satellite REST APIs
// ---------------------------------------------------------------------------

interface SatelliteResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}
type SatelliteRequest = annexControl.ControlRequestInput & {
  timeoutMs: number;
  /** Private escape hatch for the fixed update recovery requests only. */
  updateRecovery?: boolean;
  signal?: AbortSignal;
  maxResponseBytes?: number;
  /** Private watch requests never select a different transport from their captured stream. */
  privateWatchVia?: 'direct' | 'reverse';
};

function updateRecoveryDirectReady(sat: SatelliteConnectionInternal | undefined): sat is SatelliteConnectionInternal {
  const peer = sat && annexPeers.getPeer(sat.fingerprint);
  return !!sat && !!peer && !annexPeers.peerNeedsPairing(peer) && !sat.needsPairing && controllerReadsRunning && (sat.state === 'connected'
    || ((sat.state === 'disconnected' || sat.state === 'connecting') && ['incompatible', 'incompatible-local', 'incompatible-remote'].includes(sat.problem?.code ?? '')));
}

function fixedUpdateRecoveryRequest(input: SatelliteRequest): boolean {
  if (input.method === 'GET') return input.path === UPDATE_RECOVERY_PATH && input.body === undefined;
  if (input.method !== 'POST' || input.path !== '/api/v1/mobile/commands' || typeof input.body !== 'string') return false;
  try {
    const command = JSON.parse(input.body ?? 'null');
    return !!command && ['app.update.check', 'app.update.request', 'grant.answer'].includes(command.type);
  } catch { return false; }
}

async function requestSatelliteRaw(fingerprint: string, input: SatelliteRequest): Promise<SatelliteResponse> {
  if (input.signal?.aborted) throw Object.assign(new annexControl.ControlRequestError('cancelled', false, randomUUID()), { message: 'Annex request aborted.' });
  const sat = satelliteFor(fingerprint);
  const key = sat?.fingerprint ?? fingerprint.toLowerCase();
  if (input.updateRecovery && !fixedUpdateRecoveryRequest(input)) throw new Error('Unsupported update recovery request');
  const recoveryDirect = input.updateRecovery && updateRecoveryDirectReady(sat);
  if (input.privateWatchVia && !/^\/api\/v1\/(?:projects\/[^/?]+\/files\/watches|file-watches\/[^/?]+(?:\/events(?:\?.*)?)?)$/.test(input.path)) throw new Error('watch_invalid_route');
  const route = selectRequestRoute(key, annexIdentity.getIdentity()?.fingerprint ?? '', {
    direct: input.privateWatchVia === 'reverse' ? null : sat?.state === 'connected' || recoveryDirect ? { fingerprint: key, host: sat.host, port: sat.mainPort, source: 'known' } : null,
    reverse: input.privateWatchVia !== 'direct' && reverseControllerReadReady(key),
  });
  if (!route) throw Object.assign(new annexControl.ControlRequestError('transport_unavailable', false, randomUUID()), { message: 'Satellite not connected' });
  const lease: SatelliteRequestLease = {
    ...(recoveryDirect && route.via === 'direct' && { updateRecovery: { host: sat.host, port: sat.mainPort } }),
    fingerprint: key, via: route.via, trust: controllerReadTrust(key),
    linkEpoch: annexControl.getAcceptedLinkEpoch(key), satellite: sat,
    connectionEpoch: sat ? connectionEpochs.get(sat.id) ?? 0 : 0, controller: new AbortController(),
  };
  const signal = input.signal ? AbortSignal.any([input.signal, lease.controller.signal]) : lease.controller.signal;
  const requestId = randomUUID();
  satelliteRequests.add(lease);
  try {
    const response = route.via === 'reverse'
      ? await annexControl.request(key, input, { signal, requestId, timeoutMs: input.timeoutMs, maxResponseBytes: input.maxResponseBytes }).catch((error: unknown) => {
        // Retiring the lease aborts the request locally; that is the route or its authority going, not a caller's cancel.
        if (error instanceof annexControl.ControlRequestError && error.code === 'cancelled' && !input.signal?.aborted && lease.controller.signal.aborted) {
          throw new annexControl.ControlRequestError(leaseRetirement(lease), error.indeterminate, error.requestId);
        }
        throw error;
      })
      : await new Promise<SatelliteResponse>((resolve, reject) => {
        let settled = false;
        const onAbort = () => fail(new Error('Annex request aborted.'));
        const fail = (error: Error) => {
          if (!settled) { settled = true; signal.removeEventListener('abort', onAbort); reject(error); }
        };
        const tlsOptions = pinnedTlsOptionsFor(key);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) { onAbort(); return; }
        try {
          const req = https.request(`https://${bracketHost(route.route.host)}:${route.route.port}${input.path}`, {
            ...tlsOptions, method: input.method, timeout: input.timeoutMs, signal,
            headers: { ...input.headers, [ANNEX_CLIENT_HEADER]: serializeAnnexClientHeader(localAnnexClientInfo())!, ...(input.body !== undefined && { 'Content-Length': Buffer.byteLength(input.body) }) },
          }, (res) => {
            const chunks: Buffer[] = [];
            let bytes = 0;
            res.on('error', fail);
            res.on('data', (chunk: Buffer) => {
              if (settled || signal.aborted) return;
              bytes += chunk.byteLength;
              if (input.maxResponseBytes !== undefined && bytes > input.maxResponseBytes) {
                const error = new Error('Annex response exceeds its byte limit.');
                fail(error);
                req.destroy(error);
                return;
              }
              chunks.push(chunk);
            });
            res.on('end', () => {
              if (settled || signal.aborted) return;
              settled = true;
              signal.removeEventListener('abort', onAbort);
              resolve({ status: res.statusCode ?? 0, headers: res.headers ?? {}, body: Buffer.concat(chunks) });
            });
            res.on('close', () => { if (!settled) fail(new Error('Annex response closed before completion.')); });
          });
          req.on('error', fail);
          req.on('timeout', () => { fail(new Error('Timeout')); req.destroy(); });
          if (input.body !== undefined) req.write(input.body);
          req.end();
        } catch (error) {
          signal.removeEventListener('abort', onAbort);
          throw error;
        }
      });
    if (signal.aborted || !satelliteRequestCurrent(lease)) {
      if (route.via === 'reverse') throw new annexControl.ControlRequestError(
        input.signal?.aborted ? 'cancelled' : leaseRetirement(lease), !['GET', 'HEAD'].includes(input.method), requestId,
      );
      throw new Error('Annex request aborted.');
    }
    if (response.headers?.[ANNEX_SERVER_HEADER] !== undefined && lease.trust === controllerReadTrust(key)) {
      const pin = annexPeers.getPeer(key)?.tlsCertificateFingerprint;
      if (pin) annexPeers.recordClientInfo(key, pin, parseAnnexClientHeader(response.headers?.[ANNEX_SERVER_HEADER]));
    }
    if (sat && response.status === 401) noteRestRefusal(sat, response.status, response.body.toString('utf8'));
    return response;
  } finally { satelliteRequests.delete(lease); }
}

async function satelliteHttpsRequest(
  fingerprint: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  urlPath: string,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const traceparent = currentTraceparent();
  const response = await requestSatelliteRaw(fingerprint, {
    method, path: urlPath, timeoutMs: 30_000, ...(body && { body: JSON.stringify(body) }),
    headers: { ...(body && { 'content-type': 'application/json' }), ...(traceparent && { traceparent }) },
  });
  const text = response.body.toString('utf8');
  if (response.status >= 200 && response.status < 300) {
    try { return JSON.parse(text); }
    catch { return text; /* telemetry-exempt: existing JSON-or-text API. */ }
  }
  const sat = satelliteFor(fingerprint);
  if (sat) noteRestRefusal(sat, response.status, text);
  throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
}

// ---------------------------------------------------------------------------
// Chat across desktops (#2390): a satellite's chat agents, through the same
// pinned routes and commands its phones use (docs/mobile-control-v1.md).
// ---------------------------------------------------------------------------

/** Project REST routes share pinned direct/reverse HTTP transport, without command allowlist changes. */
export async function requestProjectManagement(machine: string, operation: import('../../shared/remote-project-management').ProjectManagementOperation, input: Record<string, unknown>): Promise<import('../../shared/remote-project-management').ProjectManagementResult> {
  const computer = satelliteFor(machine)?.alias ?? machine;
  const projectId = typeof input.projectId === 'string' ? input.projectId : '';
  const { projectId: _projectId, ...body } = input;
  const route = operation === 'add' ? 'add' : operation === 'imports' ? 'imports' : operation === 'cancel-import' ? 'imports/cancel' : `${encodeURIComponent(projectId)}/${operation === 'preview' ? 'close-preview' : operation === 'update' ? 'settings' : operation === 'save-defaults' ? 'defaults' : operation}`;
  const readOnly = ['preview', 'settings', 'defaults', 'reset-preview', 'imports'].includes(operation);
  try {
    const response = await satelliteJson(machine, readOnly ? 'GET' : 'POST', `/api/v1/mobile/projects/${route}`, readOnly ? undefined : body);
    if (response.status === 404 || response.status === 405) return { status: 'unavailable', computer, message: `Not available on ${computer} (older version).` };
    const result = response.body as import('../../shared/remote-project-management').ProjectManagementResult;
    if (result && ['completed', 'queued', 'needs_approval', 'refused', 'indeterminate'].includes(result.status) && typeof result.computer === 'string') return result;
    return { status: 'refused', computer, message: `The request was refused by ${computer} (HTTP ${response.status}).` };
  } catch {
    // telemetry-exempt: no completed result was received; writes are never silently retried.
    return { status: 'indeterminate', computer, message: `Could not confirm the operation on ${computer}. Reconnect and refresh before retrying.` };
  }
}

/** Each connected satellite's command epoch, read from its chat pages or capabilities. */
const satelliteEpochs = new Map<string, string>();

/** Existing phone commands, except answers which keep dedicated human UI paths. */
export const REMOTE_CHAT_COMMANDS = DESKTOP_REMOTE_COMMANDS;

/** A JSON POST to another machine over the pinned connection (#3064, agent calls and connections). */
/** Explicit peer report fetch only; local/cache status readers never call this. */
export async function requestAnnexPeerStatus(machine: string, debug = false): Promise<unknown> {
  const response = await requestSatelliteRaw(machine, { method: 'GET', path: `/api/v1/annex/status${debug ? '?debug=1' : ''}`, timeoutMs: 15_000, maxResponseBytes: 1024 * 1024 });
  if (response.status !== 200) throw new Error('annex_peer_status_refused');
  return JSON.parse(response.body.toString('utf8'));
}

export async function requestDirectCallReceipt(machine: string, query: import('./annex-agent-calls').DirectCallReceiptQuery): Promise<unknown> {
  const params = new URLSearchParams({ callId: query.callId, callerId: query.callerId, targetId: query.targetId,
    sender: query.epoch.sender, receiver: query.epoch.receiver, payloadHash: query.payloadHash });
  const response = await satelliteJson(machine, 'GET', `/api/v1/network/agent-call-receipt?${params}`, undefined, { maxResponseBytes: 4096 });
  if (response.status === 503 && (response.body as { error?: string } | null)?.error === 'delivery_store_unavailable') {
    const { DirectCallReceiptStoreError } = await import('./annex-agent-calls');
    throw new DirectCallReceiptStoreError('delivery_store_unavailable');
  }
  return response.status === 200 ? response.body : undefined;
}

/** A pinned catalog GET: cancellation ends it, and reverse control never retains its body by ID. */
export async function requestAgentProjectCatalog(machine: string, query: import('./annex-agent-calls').ProjectCatalogQuery,
  options: { signal: AbortSignal; maxResponseBytes: number }): Promise<{ status: number; body: unknown }> {
  const params = new URLSearchParams({ callerId: query.callerId, sender: query.epoch.sender, receiver: query.epoch.receiver });
  if (query.followUp) { params.set('operationId', query.followUp.operationId); params.set('requestId', query.followUp.requestId); }
  const response = await requestSatelliteRaw(machine, { method: 'GET', path: `/api/v1/network/agent-project-catalog?${params}`,
    timeoutMs: 10_000, signal: options.signal, maxResponseBytes: Math.min(options.maxResponseBytes, 512 * 1024) });
  return { status: response.status, body: JSON.parse(response.body.toString('utf8')) };
}

/** Negotiate the distinct group-intent contract on this pinned selected machine. */
export async function supportsGroupAgentCalls(machine: string): Promise<boolean> {
  const response = await postToMachine(machine, '/api/v1/network/agent-delivery-capabilities', {}, { maxResponseBytes: 4096 });
  if (response.status === 404) return false;
  if (response.status !== 200) throw new Error('group_call_negotiation_unavailable');
  const body = response.body as Record<string, unknown> | null;
  return !!body && body.deliveryVersion === 1 && body.receiptBoundary === 'runtime-accepted' && body.groupCallVersion === 1;
}

/** Ordinary wakes require the recipient's grant/Ask contract, not just input receipts. */
export async function supportsAgentWakeGrants(machine: string): Promise<boolean> {
  const response = await postToMachine(machine, '/api/v1/network/agent-delivery-capabilities', {}, { maxResponseBytes: 4096 });
  if (response.status === 404) return false;
  if (response.status !== 200) throw new Error('wake_grant_negotiation_unavailable');
  const body = response.body as Record<string, unknown> | null;
  return !!body && body.deliveryVersion === 1 && body.receiptBoundary === 'runtime-accepted' && body.wakeGrantVersion === 1;
}

export async function supportsHeldAgentMessages(machine: string): Promise<boolean> {
  const response = await postToMachine(machine, '/api/v1/network/agent-delivery-capabilities', {}, { maxResponseBytes: 4096 });
  if (response.status === 404) return false;
  if (response.status !== 200) throw new Error('held_message_negotiation_unavailable');
  const body = response.body as Record<string, unknown> | null;
  return !!body && body.deliveryVersion === 1 && body.receiptBoundary === 'runtime-accepted' && body.heldMessageVersion === 1;
}

/** Rechecks only a retained source admission; no approval or execution is requested. */
export async function requestHeldMessageCheck(machine: string, query: import('./annex-agent-calls').DirectCallReceiptQuery): Promise<{ status: number; body: unknown }> {
  const params = new URLSearchParams({ callId: query.callId, callerId: query.callerId, targetId: query.targetId,
    sender: query.epoch.sender, receiver: query.epoch.receiver, payloadHash: query.payloadHash });
  const response = await requestSatelliteRaw(machine, { method: 'GET', path: `/api/v1/network/held-message-check?${params}`, timeoutMs: 10_000, maxResponseBytes: 4096 });
  return { status: response.status, body: JSON.parse(response.body.toString('utf8')) };
}

/** Pinned, cancellable, non-retained MCP Actions read. Never uses the human catalog. */
export async function requestAgentActionsCatalog(machine: string, query: import('./annex-agent-calls').ProjectCatalogQuery,
  options: { signal: AbortSignal; maxResponseBytes: number }): Promise<{ status: number; body: unknown }> {
  const params = new URLSearchParams({ callerId: query.callerId, sender: query.epoch.sender, receiver: query.epoch.receiver });
  if (query.followUp) { params.set('operationId', query.followUp.operationId); params.set('requestId', query.followUp.requestId); }
  const response = await requestSatelliteRaw(machine, { method: 'GET', path: `/api/v1/network/agent-actions-catalog?${params}`,
    timeoutMs: 10_000, signal: options.signal, maxResponseBytes: Math.min(options.maxResponseBytes, 512 * 1024) });
  return { status: response.status, body: JSON.parse(response.body.toString('utf8')) };
}

/** Pinned, cancellable, non-retained controller read on the other computer's Dispatcher (#4011). */
export async function requestDispatcherRead(machine: string, query: import('./annex-agent-calls').DispatcherReadQuery,
  options: { signal: AbortSignal; maxResponseBytes: number }): Promise<{ status: number; body: unknown }> {
  const params = new URLSearchParams({ callerId: query.callerId, targetId: query.targetId, tool: query.tool, args: JSON.stringify(query.args),
    sender: query.epoch.sender, receiver: query.epoch.receiver });
  const response = await requestSatelliteRaw(machine, { method: 'GET', path: `/api/v1/network/dispatcher-read?${params}`,
    timeoutMs: 10_000, signal: options.signal, maxResponseBytes: Math.min(options.maxResponseBytes, 512 * 1024) });
  return { status: response.status, body: JSON.parse(response.body.toString('utf8')) };
}

export function postToMachine(machine: string, urlPath: string, body: Record<string, unknown>, options?: { signal?: AbortSignal; maxResponseBytes?: number }): Promise<{ status: number; body: unknown }> {
  return satelliteJson(machine, 'POST', urlPath, body, options);
}

/** A person's terminal approval, over the host's existing pinned permission endpoint. */
export async function respondPermission(satelliteId: string, agentId: string, requestId: string, decision: 'allow' | 'deny', reviewedDigest?: string): Promise<PermissionResolveOutcome> {
  const res = await postToMachine(satelliteId, `/api/v1/agents/${encodeURIComponent(agentId)}/permission-response`, { requestId, decision, ...(reviewedDigest && { reviewedDigest }) });
  const body = res.body && typeof res.body === 'object' ? res.body : {};
  if (res.status === 200 && 'ok' in body && body.ok === true) return { status: 'resolved' };
  const error = 'error' in body ? body.error : undefined;
  if (error === 'request_not_found') return { status: 'rejected', reason: 'not_found' };
  if (error === 'agent_mismatch') return { status: 'rejected', reason: 'agent_mismatch' };
  throw new Error(error === 'incomplete_representation'
    ? 'This request is only a preview. Review and answer the complete request on its host computer.'
    : `That computer refused the decision${typeof error === 'string' ? ` (${error})` : ''}.`);
}

/** A JSON request over the pinned connection, answering its status and body whatever the status. */
async function satelliteJson(fingerprint: string, method: 'GET' | 'POST', urlPath: string, body?: Record<string, unknown>, options?: { signal?: AbortSignal; maxResponseBytes?: number }): Promise<{ status: number; body: unknown; retryAfterMs?: number }> {
  const response = await requestSatelliteRaw(fingerprint, {
    method, path: urlPath, timeoutMs: 30_000, ...options,
    ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(body.type === 'grant.answer' && { [APPROVAL_FEATURES_HEADER]: DESKTOP_CLIENT_APPROVAL_FEATURES.join(',') }) } }),
  });
  const text = response.body.toString('utf8');
  const sat = satelliteFor(fingerprint);
  if (sat) noteRestRefusal(sat, response.status, text);
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch { /* telemetry-exempt: the status still says what happened. */ }
  const retryAfter = response.status === 429 ? response.headers['retry-after'] : undefined;
  const header = Array.isArray(retryAfter) ? retryAfter[0] : retryAfter;
  const delay = header === undefined ? NaN : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return { status: response.status, body: parsed,
    ...(Number.isFinite(delay) && { retryAfterMs: Math.min(2 ** 31 - 1, Math.max(250, delay)) }),
  };
}

function rememberEpoch(fingerprint: string, body: unknown): void {
  const epoch = (body as { epoch?: unknown } | null)?.epoch;
  if (typeof epoch === 'string' && epoch) satelliteEpochs.set(fingerprint, epoch);
}

/** A page of a satellite chat agent's transcript, with its state, pending prompts and epoch. */
export async function requestChatPage(fingerprint: string, agentId: string, opts: { beforeSeq?: number; limit?: number; fullEventSeq?: number; sessionId?: string; permissionRequestId?: string } = {}): Promise<unknown> {
  if (opts.fullEventSeq !== undefined || opts.permissionRequestId !== undefined) {
    let route: string;
    if (opts.permissionRequestId !== undefined && typeof opts.permissionRequestId === 'string' && opts.permissionRequestId.length > 0 && opts.permissionRequestId.length <= 256) {
      route = `/api/v1/agents/${encodeURIComponent(agentId)}/permissions/${encodeURIComponent(opts.permissionRequestId)}`;
    } else {
      if (!Number.isSafeInteger(opts.fullEventSeq) || opts.fullEventSeq < 1 || typeof opts.sessionId !== 'string' || !opts.sessionId || opts.sessionId.length > 256) throw new Error('Invalid full-event query');
      route = `/api/v1/mobile/agents/${encodeURIComponent(agentId)}/chat/events/${opts.fullEventSeq}?sessionId=${encodeURIComponent(opts.sessionId)}`;
    }
    const full = await satelliteJson(fingerprint, 'GET', route, undefined, { maxResponseBytes: 32 * 1024 * 1024 });
    if (full.status !== 200) throw new Error(`The complete request is unavailable (HTTP ${full.status}).`);
    return full.body;
  }
  const query = new URLSearchParams();
  if (opts.beforeSeq !== undefined) query.set('beforeSeq', String(opts.beforeSeq));
  if (opts.limit !== undefined) query.set('limit', String(opts.limit));
  const qs = query.toString();
  const res = await satelliteJson(fingerprint, 'GET', `/api/v1/mobile/agents/${encodeURIComponent(agentId)}/chat${qs ? `?${qs}` : ''}`);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  rememberEpoch(fingerprint, res.body);
  return res.body;
}

/** Desktop controller reads use pinned TLS, but never the mobile command endpoint. */
async function directControllerChatRead<T>(sat: SatelliteConnectionInternal, path: string): Promise<ControllerReadResult<T>> {
  try {
    const res = await satelliteJson(sat.fingerprint, 'GET', path, undefined, { maxResponseBytes: CONTROLLER_CHAT_MAX_BYTES });
    if (res.status === 404 || res.status === 405) return { status: 'unavailable' };
    if (res.status === 401 || res.status === 403) return { status: 'forbidden' };
    if (res.status === 429) return { status: 'rate_limited', retryAfterMs: res.retryAfterMs ?? 1000 };
    if (res.status !== 200 || !res.body || typeof res.body !== 'object') return { status: 'error' };
    return { status: 'ok', value: res.body as T };
  } catch {
    // telemetry-exempt: a bounded state, never a remote error containing conversation text.
    return { status: sat.state === 'connected' ? 'error' : 'offline' };
  }
}

async function controllerChatRead<T>(machine: string, path: string): Promise<ControllerReadResult<T>> {
  const fingerprint = machine.toLowerCase();
  const sat = satelliteFor(machine);
  const route = selectRequestRoute(fingerprint, annexIdentity.getIdentity()?.fingerprint ?? '', {
    direct: sat?.state === 'connected' ? { fingerprint, host: sat.host, port: sat.mainPort, source: 'known' } : null,
    reverse: reverseControllerReadReady(fingerprint),
  });
  if (!route) return { status: 'offline' };
  if (route.via === 'direct' && sat) return directControllerChatRead<T>(sat, path);
  const lease: ControllerReadLease = {
    fingerprint, trust: controllerReadTrust(fingerprint), revision: getControllerReadObservation(fingerprint).revision,
    controller: new AbortController(),
  };
  controllerReads.add(lease);
  try {
    const res = await annexControl.request(fingerprint, { method: 'GET', path }, {
      signal: lease.controller.signal, timeoutMs: 30_000, maxResponseBytes: CONTROLLER_CHAT_MAX_BYTES,
    });
    if (!controllerReadCurrent(lease)) return { status: 'offline' };
    const text = res.body.toString('utf8');
    if (sat) noteRestRefusal(sat, res.status, text);
    if (res.status === 404 || res.status === 405) return { status: 'unavailable' };
    if (res.status === 401 || res.status === 403) return { status: 'forbidden' };
    if (res.status === 429) {
      const header = res.headers['retry-after'];
      const delay = header === undefined ? NaN : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
      return { status: 'rate_limited', retryAfterMs: Number.isFinite(delay) ? Math.min(2 ** 31 - 1, Math.max(250, delay)) : 1000 };
    }
    if (res.status !== 200) return { status: 'error' };
    const body: unknown = JSON.parse(text);
    if (!body || typeof body !== 'object') return { status: 'error' };
    return { status: 'ok', value: body as T };
  } catch {
    // telemetry-exempt: a bounded state, never remote error text.
    return { status: controllerReadCurrent(lease) ? 'error' : 'offline' };
  } finally { controllerReads.delete(lease); }
}

function captureDetailsRead(sat: SatelliteConnectionInternal): (() => boolean) | undefined {
  const fingerprint = sat.fingerprint;
  const via = directSatelliteReady(fingerprint) ? 'direct' : reverseControllerReadReady(fingerprint) ? 'reverse' : undefined;
  if (!via) return undefined;
  const epoch = connectionEpochs.get(sat.id) ?? 0, stream = sat.stream, ws = sat.ws;
  const trust = controllerReadTrust(fingerprint), peer = annexPeers.getPeer(fingerprint);
  const role = peer?.role, kind = peer?.kind, pending = peer?.networkPending;
  const observation = via === 'reverse' ? getControllerReadObservation(fingerprint) : undefined;
  const linkEpoch = via === 'reverse' ? annexControl.getAcceptedLinkEpoch(fingerprint) : undefined;
  return () => {
    const now = annexPeers.getPeer(fingerprint);
    if (satelliteFor(fingerprint) !== sat || sat.stream !== stream || sat.ws !== ws || sat.needsPairing
      || (connectionEpochs.get(sat.id) ?? 0) !== epoch || controllerReadTrust(fingerprint) !== trust
      || now?.role !== role || now?.kind !== kind || now?.networkPending !== pending) return false;
    if (via === 'direct') return sat.state === 'connected';
    const current = getControllerReadObservation(fingerprint);
    return sat.state !== 'connected' && current.ready && current.revision === observation?.revision
      && annexControl.getAcceptedLinkEpoch(fingerprint) === linkEpoch;
  };
}

/** A read-only host summary. Older hosts have no route; never fall back to local files or a write. */
export async function requestAgentSettings(machine: string, agentId: string): Promise<ControllerReadResult<RemoteAgentSettings>> {
  const sat = satelliteFor(machine);
  if (!sat) return { status: 'offline' };
  const current = captureDetailsRead(sat);
  if (!current || !current()) return { status: 'offline' };
  try {
    const res = await satelliteJson(sat.fingerprint, 'GET', `/api/v1/agents/${encodeURIComponent(agentId)}/settings-details`, undefined, { maxResponseBytes: REMOTE_SETTINGS_MAX_BYTES });
    if (!current()) return { status: 'offline' };
    if (res.status === 404 || res.status === 405) return { status: 'unavailable' };
    if (res.status === 401 || res.status === 403) return { status: 'forbidden' };
    if (res.status === 429) return { status: 'rate_limited', retryAfterMs: res.retryAfterMs ?? 1000 };
    if (res.status !== 200 || !isRemoteAgentSettings(res.body, agentId)) return { status: 'error' };
    return { status: 'ok', value: res.body };
  } catch {
    // telemetry-exempt: the Settings card shows a safe state without host error content.
    return { status: current() ? 'error' : 'offline' };
  }
}

/** Metadata denial revokes only the positive admission it was read under; legacy retained snapshot data stays untouched. */
function invalidateSnapshotAdmission(sat: SatelliteConnectionInternal, admitted: string | undefined): void {
  if (!sat.snapshotReceipt || sat.snapshotReceipt !== admitted) return;
  sat.snapshotReceipt = undefined;
  broadcastSatellitesChanged();
}

/** Explicit selected-host role GET. Never resolves an address, caches a role or falls back to another surface.
 * A Connections or Actions page query must name the role agent its first page returned; a different role is an error. */
export async function requestDispatcherDetails(machine: string, query?: SelectedDispatcherPageQuery, expectedAgentId?: string): Promise<ControllerReadResult<SelectedDispatcherDetails>> {
  // Capture the page identity before any await, then validate the copy; no caller object can retarget the URL or response check.
  let copy: unknown;
  try { copy = query === undefined ? undefined : { ...query }; }
  catch { return { status: 'error' }; /* telemetry-exempt: an unreadable caller query is invalid, never partially used. */ }
  const expected = expectedAgentId, valid = copy === undefined ? undefined : isSelectedDispatcherPageQuery(copy) ? copy : null;
  if (valid === null || valid && (typeof expected !== 'string' || !expected)) return { status: 'error' };
  const page: Readonly<SelectedDispatcherPageQuery> | undefined = !valid ? undefined : valid.card === 'actions'
    ? Object.freeze({ card: valid.card, source: valid.source, offset: valid.offset ?? 0, ...(valid.selection !== undefined && { selection: valid.selection }) })
    : Object.freeze({ card: valid.card, source: valid.source, offset: valid.offset ?? 0, projectOffset: valid.projectOffset ?? 0 });
  const sat = satelliteFor(machine);
  if (!sat) return { status: 'offline' };
  const transportCurrent = captureDetailsRead(sat);
  if (!transportCurrent || !transportCurrent()) return { status: 'offline' };
  const peer = annexPeers.getPeer(sat.fingerprint), pin = peer?.tlsCertificateFingerprint;
  if (!peer || !pin || peer.networkPending || !annexPeers.controlledFromHere(peer)) return { status: 'forbidden' };
  const receipt = sat.snapshotReceipt;
  const current = () => transportCurrent() && sat.snapshotReceipt === receipt;
  try {
    const params = page && new URLSearchParams(page.card === 'actions'
      ? { card: page.card, source: page.source, offset: String(page.offset ?? 0), ...(page.selection !== undefined && { selection: page.selection }) }
      : { card: page.card, source: page.source, offset: String(page.offset ?? 0), projectOffset: String(page.projectOffset ?? 0) });
    const res = await satelliteJson(sat.fingerprint, 'GET', `/api/v1/dispatcher/details${params ? `?${params}` : ''}`, undefined, { maxResponseBytes: REMOTE_DETAILS_MAX_BYTES });
    if (!current()) return { status: 'offline' };
    // An older host rejects any role query; its role pages are unavailable, not an error.
    if (res.status === 404 || res.status === 405 || res.status === 409 || page && res.status === 400) return { status: 'unavailable' };
    if (res.status === 401 || res.status === 403) { invalidateSnapshotAdmission(sat, receipt); return { status: 'forbidden' }; }
    if (res.status === 429) return { status: 'rate_limited', retryAfterMs: res.retryAfterMs ?? 1000 };
    if (res.status !== 200) return { status: 'error' };
    const body: unknown = res.body;
    if (page) return isSelectedDispatcherPage(body, page) && body.agentId === expected ? { status: 'ok', value: body } : { status: 'error' };
    return isSelectedDispatcherDetails(body) ? { status: 'ok', value: body } : { status: 'error' };
  } catch {
    // telemetry-exempt: bounded status only; never a local/controller/mobile fallback.
    return { status: current() ? 'error' : 'offline' };
  }
}

/** Same pinned paired-desktop read, with a bounded allowlisted Details response. */
export async function requestAgentDetails(machine: string, agentId: string, query?: RemoteDetailsQuery): Promise<ControllerReadResult<RemoteAgentDetails>> {
  // Capture the page identity once, before transport awaits, and validate that frozen copy; no caller object can retarget the response.
  let page: Readonly<RemoteDetailsQuery> | undefined;
  try { page = query === undefined ? undefined : Object.freeze({ ...query }); }
  catch { return { status: 'error' }; /* telemetry-exempt: an unreadable caller query is invalid, never partially used. */ }
  if (page !== undefined && !isRemoteDetailsQuery(page)) return { status: 'error' };
  const board = page?.card === 'canvases' && page.source === REMOTE_CANVAS_BOARD_SOURCE ? page : undefined;
  const params = board ? new URLSearchParams({ card: board.card, source: board.source, member: board.member, selection: board.selection })
    : page && !(page.card === 'canvases' && page.source === REMOTE_CANVAS_BOARD_SOURCE) ? new URLSearchParams({ card: page.card, source: page.source, offset: String(page.offset ?? 0), ...((page.card === 'skills-mcp' || page.card === 'actions' || page.card === 'canvases') ? page.selection ? { selection: page.selection } : {} : { projectOffset: String(page.projectOffset ?? 0) }) }) : undefined;
  const sat = satelliteFor(machine);
  if (!sat) return { status: 'offline' };
  const current = captureDetailsRead(sat);
  if (!current || !current()) return { status: 'offline' };
  // A late denial may revoke only the receipt it was read under, never one minted by a newer snapshot.
  const receipt = sat.snapshotReceipt;
  try {
    const res = await satelliteJson(sat.fingerprint, 'GET', `/api/v1/agents/${encodeURIComponent(agentId)}/details${params ? `?${params}` : ''}`, undefined, { maxResponseBytes: REMOTE_DETAILS_MAX_BYTES });
    if (!current()) return { status: 'offline' };
    if (res.status === 404 || res.status === 405 || page && res.status === 400) return { status: 'unavailable' };
    if (res.status === 401 || res.status === 403) { invalidateSnapshotAdmission(sat, receipt); return { status: 'forbidden' }; }
    if (res.status === 429) return { status: 'rate_limited', retryAfterMs: res.retryAfterMs ?? 1000 };
    if (res.status !== 200 || !isRemoteAgentDetails(res.body, agentId)) return { status: 'error' };
    if (!page && (res.body.connectionPageOnly === true || res.body.helperPageOnly === true || res.body.inventoryPageOnly === true)) return { status: 'error' };
    if (page?.card === 'skills-mcp' || page?.card === 'actions' || page?.card === 'canvases') {
      if (res.body.inventoryPages !== 1) return { status: 'unavailable' };
      if (!res.body.inventoryPage) return { status: 'error' };
      const response = res.body.inventoryPage;
      if (board) {
        // Main binds only what it asked for (agent, member, selection); the renderer binds the captured row and board context.
        return res.body.inventoryPageOnly === true && isRemoteCanvasBoardPage(response) && response.agentId === agentId && response.member === board.member
          && response.selection === board.selection ? { status: 'ok', value: res.body } : { status: 'error' };
      }
      if (response.source === REMOTE_CANVAS_BOARD_SOURCE || page.source === REMOTE_CANVAS_BOARD_SOURCE) return { status: 'error' };
      if (res.body.inventoryPageOnly !== true || response.source !== page.source || response.offset !== (page.offset ?? 0)
        || response.state === 'recorded' && page.selection !== undefined && response.selection !== page.selection) return { status: 'error' };
    } else if (page?.card === 'orchestrate') {
      if (res.body.helperPages !== 1 || !res.body.helperPage) return { status: 'unavailable' };
      if (res.body.helperPageOnly !== true || res.body.helperPage.offset !== (page.offset ?? 0)) return { status: 'error' };
    } else if (page) {
      if (res.body.connectionPageEnvelope === 1 && res.body.cards.find((card) => card.id === 'connections')?.connectionPage && res.body.connectionPageOnly !== true) return { status: 'error' };
      const response = res.body.cards.find((card) => card.id === 'connections')?.connectionPage;
      if (!response) return { status: res.body.connectionPages === 1 ? 'error' : 'unavailable' }; // Older host ignored the additive page query.
      if (response.source !== page.source || response.offset !== (page.offset ?? 0) || response.projectOffset !== (page.projectOffset ?? 0)) return { status: 'error' };
    }
    return { status: 'ok', value: res.body };
  } catch {
    // telemetry-exempt: a bounded display status; remote errors are never shown verbatim.
    return { status: current() ? 'error' : 'offline' };
  }
}

export async function requestAgentChanges(machine: string, agentId: string, query: unknown): Promise<ControllerReadResult<RemoteAgentChanges>> {
  if (!isRemoteChangesQuery(query)) return { status: 'error' };
  const sat = satelliteFor(machine);
  if (!sat) return { status: 'offline' };
  const current = captureDetailsRead(sat);
  if (!current || !current()) return { status: 'offline' };
  const params = new URLSearchParams({ scope: query.scope });
  if (query.offset !== undefined) params.set('offset', String(query.offset));
  if (query.fileKey) params.set('fileKey', query.fileKey);
  try {
    const res = await satelliteJson(sat.fingerprint, 'GET', `/api/v1/agents/${encodeURIComponent(agentId)}/changes?${params}`, undefined, { maxResponseBytes: REMOTE_CHANGES_MAX_BYTES });
    if (!current()) return { status: 'offline' };
    if (res.status === 404 || res.status === 405) return { status: 'unavailable' };
    if (res.status === 401 || res.status === 403) return { status: 'forbidden' };
    if (res.status === 429) return { status: 'rate_limited', retryAfterMs: res.retryAfterMs ?? 1000 };
    if (res.status !== 200 || !isRemoteAgentChanges(res.body, agentId, query)) return { status: 'error' };
    return { status: 'ok', value: res.body };
  } catch {
    // telemetry-exempt: a bounded read status, never raw host errors or a local git fallback.
    return { status: current() ? 'error' : 'offline' };
  }
}

export function requestControllerChatPage(machine: string, opts: ControllerChatQuery = {}): Promise<ControllerReadResult<ControllerChatPage>> {
  const query = new URLSearchParams();
  for (const key of ['sessionId', 'beforeSeq', 'afterSeq', 'limit'] as const) {
    if (opts[key] !== undefined) query.set(key, String(opts[key]));
  }
  return controllerChatRead(machine, `${CONTROLLER_CHAT_PATH}?${query}`);
}

export function requestControllerChatSessions(machine: string): Promise<ControllerReadResult<ControllerChatSessions>> {
  return controllerChatRead(machine, `${CONTROLLER_CHAT_PATH}/sessions`);
}

/** Bounded ref/byte-only image operations; the raw transport retains its current pinned lease. */
export function requestChatMedia(machine: string, agentId: string, mediaRef: string): Promise<{ mimeType: string; data: Uint8Array }> {
  return readRemoteChatMedia(requestSatelliteRaw, machine, agentId, mediaRef);
}
export function requestChatImageUpload(machine: string, agentId: string, data: Uint8Array) {
  return uploadRemoteChatImage(requestSatelliteRaw, machine, agentId, data);
}
export function requestChatFileUpload(machine: string, agentId: string, data: Uint8Array, name?: string) {
  return name === undefined
    ? uploadRemoteChatFile(requestSatelliteRaw, machine, agentId, data)
    : uploadRemoteChatFile(requestSatelliteRaw, machine, agentId, data, name);
}

/** File chips, previews, links and local image imports in a remote chat (#4668). */
export const remoteChatFiles = {
  stat: (machine: string, agentId: string, paths: string[]) => statRemoteChatPaths(requestSatelliteRaw, machine, agentId, paths),
  preview: (machine: string, agentId: string, filePath: string) => previewRemoteChatFile(requestSatelliteRaw, machine, agentId, filePath),
  link: (machine: string, agentId: string, href: string) => resolveRemoteChatLink(requestSatelliteRaw, machine, agentId, href),
  importLocalImage: (machine: string, agentId: string, src: string) => importRemoteChatImage(requestSatelliteRaw, machine, agentId, src),
};

/** Explicit chat CLI handshake retry for a durable agent on its paired host (#4668). */
export function retryRemoteAgentHandshake(machine: string, agentId: string) {
  return retryRemoteChatHandshake(requestSatelliteRaw, machine, agentId);
}

/** A remote headless run's transcript (#4668), from the host's run records. */
export const remoteRunTranscript = {
  full: (machine: string, agentId: string) => readRemoteRunTranscript(requestSatelliteRaw, machine, agentId),
  info: (machine: string, agentId: string) => readRemoteRunTranscriptInfo(requestSatelliteRaw, machine, agentId),
  page: (machine: string, agentId: string, offset: number, limit: number) => readRemoteRunTranscriptPage(requestSatelliteRaw, machine, agentId, offset, limit),
  from: (machine: string, agentId: string, cursor: number) => readRemoteRunTranscriptFrom(requestSatelliteRaw, machine, agentId, cursor),
};

/** Full read and partial write of a remote durable agent's saved record (#4667). */
export const remoteDurableConfig = {
  get: (machine: string, projectId: string, agentId: string, forLaunch = false) =>
    readRemoteDurableConfig(requestSatelliteRaw, machine, projectId, agentId, forLaunch),
  update: (machine: string, projectId: string, agentId: string, patch: RemoteDurableConfigPatch) =>
    updateRemoteDurableConfig(requestSatelliteRaw, machine, projectId, agentId, patch),
};

/** Parsed MCP server list, skill deletion, CLI config scopes, and project config breakdown over Annex (#4667, #4013). */
export const remoteAgentSettings = {
  readMcpConfig: (machine: string, projectId: string, agentId: string) =>
    readRemoteMcpServers(requestSatelliteRaw, machine, projectId, agentId),
  readCliConfigScopes: (machine: string, projectId: string, agentId: string) =>
    readRemoteCliConfigScopes(requestSatelliteRaw, machine, projectId, agentId),
  deleteSkill: (machine: string, projectId: string, agentId: string, skillName: string) =>
    deleteRemoteSkill(requestSatelliteRaw, machine, projectId, agentId, skillName),
  getProjectConfigBreakdown: (machine: string, projectId: string, knownPluginIds: readonly string[]) =>
    readRemoteProjectConfigBreakdown(requestSatelliteRaw, machine, projectId, knownPluginIds),
  removePluginInjectionItem: (machine: string, projectId: string, itemId: string, expectedValue: string) =>
    removeRemotePluginInjectionItem(requestSatelliteRaw, machine, projectId, itemId, expectedValue),
};

/** Plugin agentConfig API remote operations over Annex (#4667 PR 3). */
export const remotePluginAgentConfig = {
  updatePluginAgentDefaults: (machine: string, projectId: string, pluginId: string, parts: PluginAgentDefaultsParts) =>
    updateRemotePluginAgentDefaults(requestSatelliteRaw, machine, projectId, pluginId, parts),
  setPluginManagedParts: (machine: string, projectId: string, pluginId: string, update: PluginManagedPartsUpdate) =>
    setRemotePluginManagedParts(requestSatelliteRaw, machine, projectId, pluginId, update),
  readPluginManagedParts: (machine: string, projectId: string, pluginId: string) =>
    readRemotePluginManagedParts(requestSatelliteRaw, machine, projectId, pluginId),
  writeSourceSkillContent: (machine: string, projectId: string, skillName: string, content: string) =>
    writeRemoteSourceSkill(requestSatelliteRaw, machine, projectId, skillName, content),
  deleteSourceSkill: (machine: string, projectId: string, skillName: string) =>
    deleteRemoteSourceSkill(requestSatelliteRaw, machine, projectId, skillName),
  writeSourceAgentTemplateContent: (machine: string, projectId: string, agentName: string, content: string) =>
    writeRemoteSourceAgentTemplate(requestSatelliteRaw, machine, projectId, agentName, content),
  deleteSourceAgentTemplate: (machine: string, projectId: string, agentName: string) =>
    deleteRemoteSourceAgentTemplate(requestSatelliteRaw, machine, projectId, agentName),
};

/** Legacy defaults remote operations over Annex (#4667). */
export const remoteLegacyDefaults = {
  describe: (machine: string, projectId: string) =>
    describeRemoteLegacyDefaults(requestSatelliteRaw, machine, projectId),
  previewImport: (machine: string, projectId: string) =>
    previewRemoteLegacyDefaultsImport(requestSatelliteRaw, machine, projectId),
  importAsParts: (machine: string, projectId: string) =>
    importRemoteLegacyDefaults(requestSatelliteRaw, machine, projectId),
  previewCopy: (machine: string, projectId: string, agentId: string) =>
    previewRemoteLegacyDefaultsCopy(requestSatelliteRaw, machine, projectId, agentId),
  copyIntoAgent: (machine: string, projectId: string, agentId: string) =>
    copyRemoteLegacyDefaultsIntoAgent(requestSatelliteRaw, machine, projectId, agentId),
  previewCopyNew: (machine: string, projectId: string, name: string, orchestrator?: string) => (
    orchestrator === undefined
      ? previewRemoteLegacyDefaultsCopyNew(requestSatelliteRaw, machine, projectId, name)
      : previewRemoteLegacyDefaultsCopyNew(requestSatelliteRaw, machine, projectId, name, orchestrator)
  ),
};

async function requestRemoteConnectionGet<T>(
  machine: string,
  urlPath: string,
  label: string,
  responseLimit: number = CONNECTIONS_PARITY_LIMITS.maxResponseBytes,
): Promise<T> {
  if (!machine || machine.length > 256 || /[\0\r\n]/.test(machine)) throw new Error('Invalid remote host');
  const maxResponseBytes = responseLimit + 1024;
  const response = await requestSatelliteRaw(machine, {
    method: 'GET',
    path: urlPath,
    timeoutMs: 15_000,
    maxResponseBytes,
  });
  if (response.status !== 200 || response.body.byteLength > maxResponseBytes) {
    if (response.status === 409 && response.body.byteLength <= maxResponseBytes) {
      let parsed: { message?: unknown } | null = null;
      try {
        parsed = JSON.parse(response.body.toString('utf8')) as { message?: unknown } | null;
      } catch {
        // telemetry-exempt: non-JSON refusal body falls back to bounded HTTP status error.
      }
      if (typeof parsed?.message === 'string' && parsed.message.length > 0 && parsed.message.length <= 500) {
        throw new Error(parsed.message);
      }
    }
    throw new Error(`The other computer refused reading ${label} (HTTP ${response.status})`);
  }
  try {
    return JSON.parse(response.body.toString('utf8')) as T;
  } catch {
    throw new Error(`Invalid ${label} response from the other computer`);
  }
}

async function requestRemoteConnectionPost<T>(
  machine: string,
  urlPath: string,
  payload: Record<string, unknown>,
  label: string,
  responseLimit: number = CONNECTIONS_PARITY_LIMITS.maxResponseBytes,
): Promise<T> {
  if (!machine || machine.length > 256 || /[\0\r\n]/.test(machine)) throw new Error('Invalid remote host');
  const maxResponseBytes = responseLimit + 1024;
  const response = await requestSatelliteRaw(machine, {
    method: 'POST',
    path: urlPath,
    body: JSON.stringify(payload),
    headers: { 'content-type': 'application/json' },
    timeoutMs: 30_000,
    maxResponseBytes,
  });
  if (response.status !== 200 || response.body.byteLength > maxResponseBytes) {
    if (response.status === 409 && response.body.byteLength <= maxResponseBytes) {
      let parsed: { committed?: unknown; message?: unknown } | null = null;
      try {
        parsed = JSON.parse(response.body.toString('utf8')) as { committed?: unknown; message?: unknown } | null;
      } catch {
        // telemetry-exempt: non-JSON refusal body falls back to bounded HTTP status error.
      }
      if (parsed?.committed === true) throw new Error('connections_committed_connection_changed');
      if (typeof parsed?.message === 'string' && parsed.message.length > 0 && parsed.message.length <= 500) {
        throw new Error(parsed.message);
      }
    }
    throw new Error(`The other computer refused ${label} (HTTP ${response.status})`);
  }
  try {
    return JSON.parse(response.body.toString('utf8')) as T;
  } catch {
    throw new Error(`Invalid ${label} response from the other computer`);
  }
}

/** Connection inventory and canvas navigation remote operations over Annex (#4664). */
export const remoteConnections = {
  getBindings: async (machine: string): Promise<McpBinding[]> => {
    const res = await requestRemoteConnectionGet<{ bindings?: unknown }>(machine, remoteBindingsPath(), 'bindings');
    if (!res || !Array.isArray(res.bindings)) throw new Error('Invalid bindings response from the other computer');
    return res.bindings as McpBinding[];
  },
  getToolConnections: async (machine: string): Promise<Array<{ agentId: string; targetId: string }>> => {
    const res = await requestRemoteConnectionGet<{ pairs?: unknown }>(machine, remoteToolConnectionsPath(), 'tool connections');
    if (!res || !Array.isArray(res.pairs)) throw new Error('Invalid tool connections response from the other computer');
    return res.pairs as Array<{ agentId: string; targetId: string }>;
  },
  getDispatcherLinks: async (machine: string): Promise<DispatcherLink[]> => {
    const res = await requestRemoteConnectionGet<{ links?: unknown }>(machine, remoteDispatcherLinksPath(), 'Dispatcher links');
    if (!res || !Array.isArray(res.links)) throw new Error('Invalid Dispatcher links response from the other computer');
    return res.links as DispatcherLink[];
  },
  getConnectionSources: async (machine: string, agentId: string): Promise<AgentConnectionSources> => {
    if (!isValidConnectionId(agentId)) throw new Error('Invalid agent id');
    return requestRemoteConnectionGet<AgentConnectionSources>(machine, remoteConnectionSourcesPath(agentId), 'connection sources');
  },
  listCardTargets: async (machine: string, agentId: string): Promise<ConnectionPickerDirectory> => {
    if (!isValidConnectionId(agentId)) throw new Error('Invalid agent id');
    return requestRemoteConnectionGet<ConnectionPickerDirectory>(machine, remoteCardTargetsPath(agentId), 'connection targets');
  },
  getTargetCanvases: async (machine: string, kind: NavigableCanvasTargetKind, targetId: string): Promise<GroupProjectNavigationIndex> => {
    if (!isNavigableCanvasTargetKind(kind)) throw new Error('Unsupported Canvas target kind.');
    if (!isValidConnectionId(targetId)) throw new Error('Invalid target id');
    return requestRemoteConnectionGet<GroupProjectNavigationIndex>(machine, remoteCanvasTargetsPath(kind, targetId), 'target canvases');
  },
  readForNavigation: async (
    machine: string,
    kind: NavigableCanvasTargetKind,
    targetId: string,
    projectId?: string,
  ): Promise<CanvasNavigationSnapshot> => {
    if (!isNavigableCanvasTargetKind(kind)) throw new Error('Unsupported Canvas target kind.');
    if (!isValidConnectionId(targetId)) throw new Error('Invalid target id');
    if (projectId !== undefined && !isValidSafeProjectId(projectId)) throw new Error('Invalid project id');
    const urlPath = projectId === undefined
      ? remoteCanvasNavigationPath(kind, targetId)
      : remoteCanvasNavigationPath(kind, targetId, projectId);
    return requestRemoteConnectionGet<CanvasNavigationSnapshot>(machine, urlPath, 'canvas navigation');
  },
  resolveAgentTarget: async (machine: string, agentId: string): Promise<RemoteAgentNavigationTarget> => {
    if (!isValidConnectionId(agentId)) throw new Error('Invalid agent id');
    return requestRemoteConnectionGet<RemoteAgentNavigationTarget>(machine, remoteAgentTargetPath(agentId), 'agent target');
  },
  getConnectionGuidance: async (machine: string, agentId: string, targetId: string): Promise<ConnectionGuidanceSnapshot> => {
    if (!isValidConnectionId(agentId) || !isValidConnectionAddress(targetId)) throw new Error('Invalid connection endpoint');
    return requestRemoteConnectionGet<ConnectionGuidanceSnapshot>(
      machine,
      remoteConnectionGuidancePath(agentId, targetId),
      'connection guidance',
      CONNECTIONS_PARITY_LIMITS.maxGuidanceResponseBytes,
    );
  },
  getConnectionToolCatalog: async (machine: string, agentId: string, targetId: string): Promise<ConnectionToolCatalog> => {
    if (!isValidConnectionId(agentId) || !isValidConnectionAddress(targetId)) throw new Error('Invalid connection endpoint');
    return requestRemoteConnectionGet<ConnectionToolCatalog>(machine, remoteConnectionToolCatalogPath(agentId, targetId), 'connection tool catalog');
  },
  previewConnectionGuidance: async (
    machine: string,
    agentId: string,
    targetId: string,
    instructions: Record<string, string>,
  ): Promise<Record<string, string>> => {
    if (!isValidConnectionId(agentId) || !isValidConnectionAddress(targetId)) throw new Error('Invalid connection endpoint');
    if (!isValidInstructionsMap(instructions)) throw new Error('Invalid connection instructions');
    const res = await requestRemoteConnectionPost<{ descriptions?: unknown }>(
      machine,
      remotePreviewConnectionGuidancePath(),
      { agentId, targetId, instructions },
      'previewing connection guidance',
      CONNECTIONS_PARITY_LIMITS.maxGuidanceResponseBytes,
    );
    if (!res || !res.descriptions || typeof res.descriptions !== 'object' || Array.isArray(res.descriptions)) {
      throw new Error('Invalid connection guidance preview response from the other computer');
    }
    return res.descriptions as Record<string, string>;
  },
  saveConnectionGuidance: async (
    machine: string,
    agentId: string,
    targetId: string,
    request: SaveConnectionGuidance,
  ): Promise<ConnectionGuidanceSnapshot> => {
    if (!isValidConnectionId(agentId) || !isValidConnectionAddress(targetId)) throw new Error('Invalid connection endpoint');
    if (!isValidSaveGuidanceRequest(request)) throw new Error('Invalid connection guidance save request');
    return requestRemoteConnectionPost<ConnectionGuidanceSnapshot>(
      machine,
      remoteSaveConnectionGuidancePath(),
      { agentId, targetId, request },
      'saving connection guidance',
      CONNECTIONS_PARITY_LIMITS.maxGuidanceResponseBytes,
    );
  },
  setInstructions: async (
    machine: string,
    agentId: string,
    targetId: string,
    instructions: Record<string, string>,
  ): Promise<void> => {
    if (!isValidConnectionId(agentId) || !isValidConnectionAddress(targetId)) throw new Error('Invalid connection endpoint');
    if (!isValidInstructionsMap(instructions)) throw new Error('Invalid connection instructions');
    await requestRemoteConnectionPost<{ ok?: boolean }>(
      machine,
      remoteSetInstructionsPath(),
      { agentId, targetId, instructions },
      'restoring wire instructions',
    );
  },
  addCardConnection: async (machine: string, request: AddCardConnection): Promise<void> => {
    if (!isValidAddCardConnection(request)) throw new Error('Invalid card connection request');
    await requestRemoteConnectionPost<{ ok?: boolean }>(
      machine,
      remoteAddCardConnectionPath(),
      { ...request },
      'adding the connection',
    );
  },
  makeTwoWay: async (machine: string, fromAgentId: string, toAgentId: string): Promise<void> => {
    if (!isValidConnectionId(fromAgentId) || !isValidConnectionId(toAgentId)) throw new Error('Invalid connection endpoint');
    await requestRemoteConnectionPost<{ ok?: boolean }>(
      machine,
      remoteMakeTwoWayPath(),
      { fromAgentId, toAgentId },
      'making the connection two-way',
    );
  },
  setDisabledTools: async (
    machine: string,
    agentId: string,
    targetId: string,
    disabledTools: string[],
    options?: { restore?: boolean; start?: boolean; turnOn?: string[] },
  ): Promise<RemoteSetDisabledToolsReply> => {
    if (!isValidConnectionId(agentId) || !isValidConnectionAddress(targetId)) throw new Error('Invalid connection endpoint');
    if (!isValidToolNameList(disabledTools)) throw new Error('Invalid disabled tools list');
    const payload: Record<string, unknown> = { agentId, targetId, disabledTools };
    if (options !== undefined) payload.options = options;
    if (!machine || machine.length > 256 || /[\0\r\n]/.test(machine)) throw new Error('Invalid remote host');
    const maxResponseBytes = CONNECTIONS_PARITY_LIMITS.maxResponseBytes + 1024;
    let response: Awaited<ReturnType<typeof requestSatelliteRaw>>;
    try {
      response = await requestSatelliteRaw(machine, {
        method: 'POST', path: remoteSetDisabledToolsPath(), body: JSON.stringify(payload), headers: { 'content-type': 'application/json' }, timeoutMs: 30_000, maxResponseBytes,
      });
    } catch {
      // telemetry-exempt: rethrown as an unknown outcome; it may have arrived, and is not sent again
      throw new SetDisabledToolsError(SET_TOOLS_UNKNOWN_MESSAGE, 'unknown');
    }
    // `waitingForHost` and `unconfirmed` mean not done: a caller must not show a tool in `disabledTools` as on.
    return readSetDisabledToolsReply(response.status, response.body.byteLength <= maxResponseBytes ? response.body.toString('utf8') : '');
  },
  setLocalWake: async (machine: string, fromAgentId: string, toAgentId: string, on: boolean): Promise<void> => {
    if (!isValidConnectionId(fromAgentId) || !isValidConnectionId(toAgentId)) throw new Error('Invalid connection endpoint');
    if (typeof on !== 'boolean') throw new Error('Invalid wake flag');
    await requestRemoteConnectionPost<{ ok?: boolean }>(
      machine,
      remoteSetLocalWakePath(),
      { fromAgentId, toAgentId, on },
      'updating local wake setting',
    );
  },
  removeConnectionSource: async (
    machine: string,
    agentId: string,
    targetId: string,
    kind: ConnectionSourceKind,
  ): Promise<RemoveConnectionSourceResult> => {
    if (!isValidConnectionId(agentId) || !isValidConnectionAddress(targetId)) throw new Error('Invalid connection endpoint');
    if (!isValidConnectionSourceKind(kind)) throw new Error('Invalid connection source kind');
    return requestRemoteConnectionPost<RemoveConnectionSourceResult>(
      machine,
      remoteRemoveConnectionSourcePath(),
      { agentId, targetId, kind },
      'removing the connection source',
    );
  },
  setToolsAcrossMachines: async (
    machine: string,
    agentId: string,
    address: string,
    outgoing: boolean,
    disabledTools: string[],
  ): Promise<void> => {
    if (!isValidConnectionId(agentId) || !isValidConnectionAddress(address)) throw new Error('Invalid connection endpoint');
    if (typeof outgoing !== 'boolean') throw new Error('Invalid connection direction');
    if (!isValidToolNameList(disabledTools, 50)) throw new Error('Invalid disabled tools list');
    await requestRemoteConnectionPost<{ ok?: boolean }>(
      machine,
      remoteSetToolsAcrossMachinesPath(),
      { agentId, address, outgoing, disabledTools },
      'updating cross-computer connection tools',
    );
  },
  removeRemoteSource: async (
    machine: string,
    agentId: string,
    address: string,
    kind: RemoteSourceRemovalKind,
  ): Promise<void> => {
    if (!isValidConnectionId(agentId) || !isValidConnectionAddress(address)) throw new Error('Invalid connection endpoint');
    if (!isValidRemoteSourceKind(kind)) throw new Error('Invalid remote source kind');
    await requestRemoteConnectionPost<{ ok?: boolean }>(
      machine,
      remoteRemoveRemoteSourcePath(),
      { agentId, address, kind },
      'removing the cross-computer connection source',
    );
  },
  bind: async (
    machine: string,
    agentId: string,
    target: RemoteBindTarget,
    cause?: McpBindCause,
  ): Promise<McpBindResult> => {
    if (!isValidConnectionId(agentId)) throw new Error('Invalid agent id');
    if (!isValidBindTarget(target)) throw new Error('Invalid bind target');
    if (cause !== undefined && !isValidBindCause(cause)) throw new Error('Invalid bind cause');
    const payload: Record<string, unknown> = { agentId, target };
    if (cause !== undefined) payload.cause = cause;
    const res = await requestRemoteConnectionPost<{ result?: McpBindResult | null }>(
      machine,
      remoteBindWirePath(),
      payload,
      'binding the canvas wire',
    );
    return res?.result ?? undefined;
  },
  unbind: async (
    machine: string,
    agentId: string,
    targetId: string,
    cause?: McpUnbindCause,
  ): Promise<McpUnbindResult> => {
    if (!isValidConnectionId(agentId) || !isValidConnectionAddress(targetId)) throw new Error('Invalid connection endpoint');
    if (cause !== undefined && !isValidUnbindCause(cause)) throw new Error('Invalid unbind cause');
    const payload: Record<string, unknown> = { agentId, targetId };
    if (cause !== undefined) payload.cause = cause;
    return requestRemoteConnectionPost<McpUnbindResult>(
      machine,
      remoteUnbindWirePath(),
      payload,
      'unbinding the canvas wire',
    );
  },
};

/** Where voice.* frames from a paired computer go (annex-voice-remote). Nothing else sees them. */
let remoteVoiceFrameHandler: ((machine: string, type: string, payload: unknown) => void) | null = null;
export function setRemoteVoiceFrameHandler(handler: ((machine: string, type: string, payload: unknown) => void) | null): void {
  remoteVoiceFrameHandler = handler;
}

/**
 * A voice call request to a paired computer, over the same path as every other
 * paired-host request. PUT isn't a control-link method yet, so it isn't sent.
 */
export async function requestRemoteVoice(
  machine: string,
  input: { method: 'GET' | 'POST' | 'DELETE' | 'PUT'; path: string; body?: string; headers?: Record<string, string>; timeoutMs: number; maxResponseBytes: number },
): Promise<{ status: number; body: Buffer }> {
  if (input.method === 'PUT') throw new Error('renegotiate_unsupported');
  const response = await requestSatelliteRaw(machine, { ...input, method: input.method });
  return { status: response.status, body: response.body };
}

/**
 * A voice heartbeat to a paired computer, on the same event connection its
 * voice.* events come on. Fire-and-forget; the frame is the broker's
 * { type, sessionId, seq, playbackDrained? }, carried in the stream's
 * { type, payload } envelope.
 */
export function sendRemoteVoiceFrame(machine: string, frame: VoiceBrokerHeartbeat): void {
  const sat = satelliteFor(machine);
  if (!sat) return;
  const payload: VoiceBrokerHeartbeat = frame.playbackDrained === true
    ? { type: frame.type, sessionId: frame.sessionId, seq: frame.seq, playbackDrained: true }
    : { type: frame.type, sessionId: frame.sessionId, seq: frame.seq };
  sendToSatelliteNow(sat.fingerprint, { type: frame.type, payload });
}

/** Whether this computer is paired with `machine`, and can reach it now. */
export function remoteVoicePeerState(machine: string): 'connected' | 'offline' | 'unpaired' {
  const key = machine.toLowerCase();
  const sat = satelliteFor(key);
  const peer = annexPeers.getPeer(sat?.fingerprint ?? key);
  if (!peer || annexPeers.peerNeedsPairing(peer) || sat?.needsPairing) return 'unpaired';
  return sat?.state === 'connected' || reverseControllerReadReady(key) ? 'connected' : 'offline';
}

/** Dispatcher remote parity operations over Annex (#4663). */
export const remoteDispatcherParity = {
  listConnectableAgents: (machine: string) =>
    listRemoteConnectableAgents(requestSatelliteRaw, machine),
  getAgentCard: (machine: string, agentId: string) =>
    readRemoteAgentCard(requestSatelliteRaw, machine, agentId),
  saveAgentCard: (machine: string, agentId: string, fields: Partial<AgentCardFields>) =>
    saveRemoteAgentCard(requestSatelliteRaw, machine, agentId, fields),
  getTeaching: (machine: string) =>
    readRemoteDispatcherTeaching(requestSatelliteRaw, machine),
  checkBehavior: (machine: string, provider: string, level: DispatcherBehavior) =>
    checkRemoteDispatcherBehavior(requestSatelliteRaw, machine, provider, level),
  setSetupStatus: (machine: string, status: Exclude<DispatcherSetupStatus, 'pending'>) =>
    setRemoteDispatcherSetupStatus(requestSatelliteRaw, machine, status),
  completeSetup: (machine: string, input: DispatcherSetupInput) =>
    completeRemoteDispatcherSetup(requestSatelliteRaw, machine, input),
  tryPersonality: (machine: string, req: TryItOutRequest) =>
    tryRemoteDispatcherPersonality(requestSatelliteRaw, machine, req),
  getLead: (machine: string) =>
    readRemoteDispatcherLead(requestSatelliteRaw, machine),
  setLead: (machine: string, leadMachine: string | null) =>
    setRemoteDispatcherLead(requestSatelliteRaw, machine, leadMachine),
  takeBack: (machine: string) =>
    takeBackRemoteDispatcherFromLead(requestSatelliteRaw, machine),
  followAgain: (machine: string) =>
    followRemoteDispatcherLeadAgain(requestSatelliteRaw, machine),
  queueForLead: (machine: string, text: string) =>
    queueRemoteMessageForLead(requestSatelliteRaw, machine, text),
};

async function currentEpoch(fingerprint: string, fresh = false): Promise<string> {
  const known = satelliteEpochs.get(fingerprint);
  if (known && !fresh) return known;
  const res = await satelliteJson(fingerprint, 'GET', '/api/v1/mobile/capabilities');
  rememberEpoch(fingerprint, res.body);
  const epoch = satelliteEpochs.get(fingerprint);
  if (!epoch) throw new Error('No command epoch from that computer');
  return epoch;
}

/**
 * Sends a chat command for a satellite's agent, and answers its receipt (a
 * rejection is a receipt too, not a throw). A stale epoch (the satellite
 * restarted) is read again once and the command sent again with a new id.
 */
export async function sendChatCommand(fingerprint: string, command: Record<string, unknown>, commandId?: string): Promise<unknown> {
  if (!(REMOTE_CHAT_COMMANDS as readonly unknown[]).includes(command.type)) throw new Error('Unsupported remote command');
  if (command.type === 'agent.restart' || command.type === 'dispatcher.restart') return postRestartCommand(fingerprint, command);
  return postMobileCommand(fingerprint, command, commandId);
}

/** Fixed recovery surface. A pending approval is answered only by the dedicated human IPC. */
export async function requestUpdateRecovery(fingerprint: string, action?: UpdateRecoveryAction, signal?: AbortSignal): Promise<UpdateRecovery> {
  if (action !== undefined && !isUpdateRecoveryAction(action)) throw new Error('Invalid update recovery action');
  const read = async (): Promise<UpdateRecovery> => {
    const response = await requestSatelliteRaw(fingerprint, { method: 'GET', path: UPDATE_RECOVERY_PATH, timeoutMs: 15_000, maxResponseBytes: 128 * 1024, updateRecovery: true, signal });
    if (response.status !== 200) throw new Error('This host does not offer update recovery, or refused access. Update it locally if needed.');
    const state: unknown = JSON.parse(response.body.toString('utf8'));
    if (!isUpdateRecovery(state) || state.machine.fingerprint.toLowerCase() !== fingerprint.toLowerCase()) throw new Error('Invalid host update recovery response');
    return state;
  };
  const state = await read();
  if (!action) return state;
  let command: Record<string, unknown>;
  if (action.kind === 'answer') {
    const approval = state.approval;
    if (!approval || approval.requestId !== action.requestId || !approval.answers.includes(action.choice)) throw new Error('This update approval expired or changed. Refresh and review it again.');
    command = { type: 'grant.answer', requestId: action.requestId, answer: action.choice, ...(action.updateMode && { updateMode: action.updateMode }) };
  } else command = { type: action.kind === 'check' ? 'app.update.check' : 'app.update.request' };
  const response = await requestSatelliteRaw(fingerprint, { method: 'POST', path: '/api/v1/mobile/commands', timeoutMs: 30_000, maxResponseBytes: 128 * 1024, updateRecovery: true, signal,
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...command, version: 1, epoch: state.epoch, commandId: randomUUID() }) });
  if (response.status === 401 || response.status === 403) throw new Error('The host refused update access. Reconnect or pair again before retrying.');
  let receipt: import('../../shared/mobile-control').MobileReceipt;
  try { receipt = JSON.parse(response.body.toString('utf8')); }
  catch { throw new Error('The host returned an unreadable update response. The outcome is unconfirmed; refresh before retrying.'); }
  if (response.status < 200 || response.status >= 300) throw new Error(receipt?.error?.message || `The host refused the update action (HTTP ${response.status}). Refresh before retrying.`);
  if (receipt?.status !== 'completed') throw new Error(receipt?.error?.message || 'The host did not confirm the update action. Refresh before retrying.');
  try { return await read(); }
  catch (error) {
    // The human answer was confirmed before the host went away for its restart.
    if (action.kind !== 'answer' || action.choice !== 'allow_once' || action.updateMode !== 'now') throw error;
    return { ...state, approval: null, update: { ...state.update, reason: 'Update approved; host is restarting.', request: {
      requestId: action.requestId, version: state.approval!.version, state: 'restarting', expiresAt: null, error: null,
    } } };
  }
}

/**
 * Wakes a satellite's sleeping chat agent with a first message (`agent.start`
 * with `resume`), for the lead Dispatcher's outbox (#3353). Main only: the
 * renderer's chat commands can't start agents.
 */
/** A host's own refusal of an update command, in the host's fixed wording. */
export class RemoteAppUpdateRefusal extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'RemoteAppUpdateRefusal'; }
}

const REMOTE_UPDATE_ACCESS_REFUSALS = new Set(['unauthorized', 'client_certificate_required', 'authorization_revoked', 'forbidden']);
/** The host's fixed update refusals (app-update-request.ts) whose wording may cross back as-is. */
const REMOTE_UPDATE_REFUSALS = new Set(['update_unsupported', 'update_check_running', 'update_request_active', 'update_not_ready', 'update_approval_capacity']);

/**
 * Only the host's fixed check and request commands. Approval answers stay with a person's click.
 * Anything but a completed receipt or an allowlisted refusal (failed, pending, outcome unknown)
 * is unconfirmed and says to check the host's update status before retrying.
 */
async function remoteAppUpdateCommand(fingerprint: string, type: 'app.update.check' | 'app.update.request', unconfirmed: string): Promise<unknown> {
  const receipt = await postMobileCommand(fingerprint.toLowerCase(), { type }) as import('../../shared/mobile-control').MobileReceipt | null;
  if (receipt?.status === 'completed') return receipt.result;
  const error = receipt && typeof receipt === 'object' ? (receipt as { error?: unknown }).error : undefined;
  const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code.slice(0, 128) : null;
  if (code && REMOTE_UPDATE_ACCESS_REFUSALS.has(code)) throw new RemoteAppUpdateRefusal(code, 'The host refused update access. Reconnect or pair again before retrying.');
  const message = typeof (error as { message?: unknown } | undefined)?.message === 'string' ? (error as { message: string }).message : null;
  if (receipt?.status === 'rejected' && code && REMOTE_UPDATE_REFUSALS.has(code) && message && message !== code) {
    throw new RemoteAppUpdateRefusal(code, message.slice(0, 500));
  }
  throw new RemoteAppUpdateRefusal(code ?? (receipt?.status === 'pending' ? 'command_pending' : 'command_unconfirmed'), unconfirmed);
}

/** Request only: the target host creates its app-wide human approval. */
export function requestRemoteAppUpdate(fingerprint: string): Promise<unknown> {
  return remoteAppUpdateCommand(fingerprint, 'app.update.request', 'The target computer did not confirm an update approval request. Check its update status before retrying.');
}

/** The host's own manual update check; it never requests or installs an update. */
export function checkRemoteAppUpdate(fingerprint: string): Promise<unknown> {
  return remoteAppUpdateCommand(fingerprint, 'app.update.check', 'The target computer did not confirm an update check. Check its update status before retrying.');
}

/** The lead outbox persists this epoch before its one dispatch attempt. */
export function leadOutboxEpoch(fingerprint: string): Promise<string> {
  return currentEpoch(fingerprint, true);
}

/** One POST to the saved host incarnation. Never refresh or replay an ambiguous delivery. */
export async function sendLeadOutboxCommand(fingerprint: string, command: Record<string, unknown>, commandId: string, epoch: string): Promise<unknown> {
  if (command.type !== 'chat.send' && command.type !== 'agent.start') throw new Error('Unsupported lead delivery');
  const response = await satelliteJson(fingerprint, 'POST', '/api/v1/mobile/commands?receiptVersion=1', { ...command, version: 1, epoch, commandId });
  const receipt = response.body as import('../../shared/mobile-control').MobileReceipt | null;
  // An explicit stale-epoch refusal proves this POST did not execute.
  if (response.status === 409 && receipt?.version === 1 && receipt.status === 'rejected' && receipt.commandId === commandId && receipt.error?.code === 'epoch_mismatch') return receipt;
  return validLeadReceipt(receipt, commandId, epoch) ? receipt : null;
}

function validLeadReceipt(value: unknown, commandId: string, epoch: string): value is import('../../shared/mobile-control').MobileReceipt {
  const receipt = value as import('../../shared/mobile-control').MobileReceipt | null;
  return receipt?.version === 1 && receipt.commandId === commandId && receipt.epoch === epoch
    && ['completed', 'pending', 'failed', 'rejected'].includes(receipt.status);
}

/** Missing or retired receipts are uncertain, never permission to send again. */
export async function readLeadOutboxReceipt(fingerprint: string, epoch: string, commandId: string): Promise<import('../../shared/mobile-control').MobileReceipt | null> {
  const response = await satelliteJson(fingerprint, 'GET', `/api/v1/mobile/command-receipt?epoch=${encodeURIComponent(epoch)}&commandId=${encodeURIComponent(commandId)}`);
  return (response.status === 200 || response.status === 202) && validLeadReceipt(response.body, commandId, epoch) ? response.body : null;
}

export function wakeChatAgentWithMessage(fingerprint: string, agentId: string, message: string, commandId: string): Promise<unknown> {
  return postMobileCommand(fingerprint, { type: 'agent.start', agentId, resume: true, message }, commandId);
}

/**
 * A person's answer, from this computer's UI, to a Clubhouse permission request
 * waiting on another computer (#3354). That computer checks it again: still
 * pending, still offered. Main only; the IPC behind it is a person's click.
 */
export function answerRemoteGrantRequest(fingerprint: string, requestId: string, answer: string, reviewedDigest?: string, updateMode?: import('../../shared/app-update').AppUpdateMode): Promise<unknown> {
  return postMobileCommand(fingerprint, { type: 'grant.answer', requestId, answer, ...(reviewedDigest && { reviewedDigest }), ...(updateMode && { updateMode }) });
}

/** Called by human chat permission/question controls; never by the generic command channel. */
export async function answerRemoteChatInteraction(fingerprint: string, command: Record<string, unknown>): Promise<unknown> {
  if (command.type !== 'chat.permission' && command.type !== 'chat.question') throw new Error('Unsupported chat answer');
  return postMobileCommand(fingerprint, command);
}

/** Called only by the helper request UI's explicit human Approve/Decline actions. */
export function answerRemoteHelperRequest(fingerprint: string, requestId: string, answer: 'approve' | 'decline', force = false): Promise<unknown> {
  if (answer !== 'approve' && answer !== 'decline') throw new Error('Unsupported helper answer');
  return postMobileCommand(fingerprint, { type: answer === 'approve' ? 'helper.approve' : 'helper.decline', requestId, ...(answer === 'approve' && force && { force: true }) });
}

/** Existing phone lifecycle commands, with host-confirmed completion. */
export async function sendLifecycleCommand(fingerprint: string, command: Record<string, unknown>): Promise<unknown> {
  if (!['agent.start', 'agent.stop', 'agent.spawn'].includes(String(command.type))) throw new Error('Unsupported lifecycle command');
  const receipt = await postMobileCommand(fingerprint, command) as import('../../shared/mobile-control').MobileReceipt;
  if (receipt?.status !== 'completed') throw new Error(receipt?.error?.message || receipt?.error?.code || 'The host did not confirm this action. Check the agent before retrying.');
  return receipt.result;
}

/** Per-agent host capability/readback. A 404 from an older host is not a local default. */
export async function requestRuntimeInfo(fingerprint: string, agentId: string): Promise<AgentRuntimeInfo> {
  const sat = satelliteFor(fingerprint);
  const current = sat && captureDetailsRead(sat);
  if (!sat || !current || !current()) throw new Error('The host is offline.');
  const response = await satelliteJson(fingerprint, 'GET', `/api/v1/agents/${encodeURIComponent(agentId)}/runtime`);
  if (!current()) throw new Error('The host connection changed.');
  if (response.status !== 200 || !isAgentRuntimeInfo(response.body, agentId)) throw new Error('The host does not provide runtime controls.');
  return response.body;
}

export async function requestRuntimeSwitch(fingerprint: string, agentId: string, mode: RuntimeMode, expectedRuntime?: RuntimeMode): Promise<AgentRuntimeSwitchResult> {
  const sat = satelliteFor(fingerprint);
  const current = sat && captureDetailsRead(sat);
  if (!sat || !current || !current()) throw new Error('The host is offline.');
  const response = await satelliteJson(fingerprint, 'POST', `/api/v1/agents/${encodeURIComponent(agentId)}/runtime`, { mode, ...(expectedRuntime && { expectedRuntime }) });
  if (!current()) throw new Error('The connection changed before the switch was confirmed. Check the host before retrying.');
  if (response.status !== 200 || !isRuntimeSwitchResult(response.body, agentId) || response.body.runtime !== mode) {
    const error = (response.body as { error?: { message?: unknown } } | null)?.error;
    throw new Error(typeof error?.message === 'string' ? error.message : 'The host did not confirm the runtime switch. Check its state before retrying.');
  }
  return response.body;
}

/** The Dispatcher settings route's answer while it is off: only Forget everything's confirmation, once it exists. */
function isDispatcherOffRead(body: unknown): body is { error: 'dispatcher_off'; forgetEverything?: { expectedState: string | null } } {
  const b = body as { error?: unknown; forgetEverything?: { expectedState?: unknown } } | null;
  if (!b || b.error !== 'dispatcher_off') return false;
  if (b.forgetEverything === undefined) return true;
  return !!b.forgetEverything && typeof b.forgetEverything === 'object' && (b.forgetEverything.expectedState === null || typeof b.forgetEverything.expectedState === 'string');
}

/** Fixed existing phone reads needed for controller editing, never an arbitrary URL proxy. */
export async function requestMobileRead(fingerprint: string, resource: string, id?: string, options?: { refresh?: boolean }): Promise<unknown> {
  let url: string;
  switch (resource) {
    case 'agent-settings': if (!id) throw new Error('Agent required'); url = `/api/v1/mobile/agents/${encodeURIComponent(id)}/settings`; break;
    case 'create-options': if (!id) throw new Error('Project required'); url = `/api/v1/mobile/projects/${encodeURIComponent(id)}/create-options`; break;
    case 'dispatcher-settings': url = '/api/v1/mobile/dispatcher/settings'; break;
    case 'helper-routing': url = options?.refresh === true ? '/api/v1/mobile/helper-routing?refresh=true' : '/api/v1/mobile/helper-routing'; break;
    default: throw new Error('Unsupported remote read');
  }
  const sat = satelliteFor(fingerprint);
  if (!sat) throw new Error('The computer is offline. Reconnect and try again.');
  const current = captureDetailsRead(sat);
  if (!current || !current()) throw new Error('The computer is offline. Reconnect and try again.');
  const response = await satelliteJson(sat.fingerprint, 'GET', url, undefined, { maxResponseBytes: 1024 * 1024 });
  if (!current()) throw new Error('The connection changed. Reload before editing.');
  // While its Dispatcher is off the host still shares Forget everything's confirmation, as its Settings offers it then (#4663).
  if (resource === 'dispatcher-settings' && response.status === 404 && isDispatcherOffRead(response.body)) return response.body;
  if (response.status !== 200) {
    const error = response.body as { message?: unknown; error?: unknown } | null;
    throw new Error(typeof error?.message === 'string' ? error.message : typeof error?.error === 'string' ? error.error : `The host refused this read (${response.status}).`);
  }
  const epoch = (response.body as { epoch?: unknown } | null)?.epoch;
  if (typeof epoch === 'string' && epoch) satelliteEpochs.set(fingerprint, epoch);
  if (resource === 'helper-routing' && response.body && typeof response.body === 'object' && !Array.isArray(response.body)) {
    const providers = (response.body as { providers?: unknown }).providers;
    if (providers && typeof providers === 'object' && !Array.isArray(providers)) {
      const fp = sat.fingerprint.toLowerCase();
      for (const listener of [...remoteHelperRoutingListeners]) {
        try {
          listener(fp, providers as Record<string, unknown>);
        } catch {
          // telemetry-exempt: an observer failure must never break the helper-routing read
        }
      }
    }
  }
  return response.body;
}

/** Long turn-end restarts retain one command identity while waiting for the host's receipt. */
async function postRestartCommand(fingerprint: string, command: Record<string, unknown>): Promise<unknown> {
  let epoch = await currentEpoch(fingerprint, false);
  let commandId = randomUUID();
  const deadline = Date.now() + 31 * 60_000;
  let retriedEpoch = false;
  while (Date.now() < deadline) {
    const response = await satelliteJson(fingerprint, 'POST', '/api/v1/mobile/commands?receiptVersion=1', { ...command, version: 1, epoch, commandId });
    const receipt = response.body as import('../../shared/mobile-control').MobileReceipt;
    if (receipt?.error?.code === 'epoch_mismatch' && !retriedEpoch) {
      retriedEpoch = true;
      epoch = await currentEpoch(fingerprint, true);
      commandId = randomUUID();
      continue;
    }
    if (receipt?.status !== 'pending') return response.body;
    // Once accepted, an epoch change leaves the outcome unknown; never restart it again.
    retriedEpoch = true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error('Restart outcome is unknown. Check the host before retrying.');
}

/** A receipt GET after an accepted policy command: this many reads, this far apart (about 4 seconds in all). */
const SETTINGS_RECEIPT_POLLS = 5;
const SETTINGS_RECEIPT_POLL_MS = 1000;
/** The host's invalid_command refusal: it answers 400 with no command id because it never read one. */
function isPlainParseRefusal(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const b = body as { commandId?: unknown; status?: unknown; error?: { code?: unknown } };
  return b.commandId === undefined && b.status === 'rejected' && !!b.error && typeof b.error === 'object' && b.error.code === 'invalid_command';
}

async function postMobileCommand(fingerprint: string, command: Record<string, unknown>, commandId?: string): Promise<unknown> {
  // A caller that retries across connections (the lead's outbox, #3353) keeps one id, so the satellite takes it once.
  if (command.type === 'agent.spawn' && command.contractVersion === 2) {
    const epoch = command.epoch;
    if (typeof epoch !== 'string' || !epoch || epoch.length > 128 || (/[\s]/.test(epoch) || Array.from(epoch).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))) throw new Error('A reviewed host epoch is required for quick-start choices. Reload the form.');
    const originalCommandId = commandId ?? randomUUID();
    // Explicit choices belong to this reviewed host incarnation. Never refresh
    // its epoch or turn a refusal into a new/downgraded spawn attempt.
    const response = await satelliteJson(fingerprint, 'POST', '/api/v1/mobile/commands', { ...command, version: 1, epoch, commandId: originalCommandId });
    return response.body;
  }
  if (command.type === 'agent.update' && (command.sandbox !== undefined || command.approvalPolicy !== undefined)) {
    const epoch = command.epoch;
    if (typeof epoch !== 'string' || !epoch || epoch.length > 128 || (/[\s]/.test(epoch) || Array.from(epoch).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))) throw new Error('Reload the original host settings before saving.');
    const sat = satelliteFor(fingerprint), current = sat && captureDetailsRead(sat);
    if (!current?.()) throw new Error('The original host connection is unavailable. Reload settings.');
    const originalCommandId = commandId ?? randomUUID();
    const valid = (body: unknown): body is import('../../shared/mobile-control').MobileReceipt => !!body && typeof body === 'object' && (body as { version?: unknown }).version === 1
      && (body as { epoch?: unknown }).epoch === epoch && (body as { commandId?: unknown }).commandId === originalCommandId
      && ['pending', 'completed', 'rejected', 'failed'].includes(String((body as { status?: unknown }).status));
    let response: Awaited<ReturnType<typeof satelliteJson>> | undefined;
    try { response = await satelliteJson(fingerprint, 'POST', '/api/v1/mobile/commands?receiptVersion=1', { ...command, version: 1, epoch, commandId: originalCommandId }); }
    catch { /* telemetry-exempt: an ambiguous policy reply permits only original-ID status reconciliation. */ }
    if (!current()) throw new Error('The connection changed. Settings outcome is unconfirmed; reload before editing.');
    if (response && valid(response.body) && (response.status === 200 && response.body.status === 'completed'
      || response.status >= 400 && (response.body.status === 'rejected' || response.body.status === 'failed'))) return response.body;
    // A plain parse refusal (no command id: the host refused before it read the command) never started anything, so it is a refusal.
    if (response && response.status === 400 && isPlainParseRefusal(response.body)) {
      const error = (response.body as { error: { code: string; message?: unknown } }).error;
      return { version: 1, epoch, commandId: originalCommandId, status: 'rejected', error: { code: error.code, message: typeof error.message === 'string' ? error.message : error.code } };
    }
    // No new POST, host epoch, command id or transport authority after dispatch. A pending receipt is read again, GET only, for a few seconds.
    const receiptPath = `/api/v1/mobile/command-receipt?epoch=${encodeURIComponent(epoch)}&commandId=${encodeURIComponent(originalCommandId)}`;
    for (let attempt = 0; attempt < SETTINGS_RECEIPT_POLLS; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, SETTINGS_RECEIPT_POLL_MS));
      const status = await satelliteJson(fingerprint, 'GET', receiptPath);
      if (!current()) throw new Error('The connection changed. Settings outcome is unconfirmed; reload before editing.');
      if (status.status === 200 && valid(status.body)) {
        if (status.body.status === 'completed' || status.body.status === 'rejected' || status.body.status === 'failed') return status.body;
        continue; // pending
      }
      break;
    }
    throw new Error('The host has not confirmed this settings command. Read settings before another explicit edit.');
  }
  const send = async (fresh: boolean) => {
    const epoch = await currentEpoch(fingerprint, fresh);
    return satelliteJson(fingerprint, 'POST', '/api/v1/mobile/commands', { ...command, version: 1, epoch, commandId: commandId ?? randomUUID() });
  };
  let res = await send(false);
  const code = (res.body as { error?: { code?: unknown } } | null)?.error?.code;
  if (code === 'epoch_mismatch') res = await send(true);
  return res.body;
}

// ---------------------------------------------------------------------------
// Git remote proxy (REST)
// ---------------------------------------------------------------------------

// This wrapper owns only the final Git/delete POST. Target serialization stays with its caller.
const operationClient = new AnnexOperationClient({
  trust: controllerReadTrust,
  request: async (host, method, path, body) => {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 10_000);
    try {
      const response = await requestSatelliteRaw(host, { method, path, timeoutMs: 10_000, signal: deadline.signal, maxResponseBytes: 128 * 1024,
        ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
      let parsed: unknown;
      try { parsed = JSON.parse(response.body.toString('utf8')); }
      catch { throw new Error('Incomplete operation response'); /* telemetry-exempt: receipt client reports not-sent/unknown at the dispatch boundary. */ }
      let refusalProof: unknown;
      const proof = response.headers?.[OPERATION_REFUSAL_HEADER];
      if (typeof proof === 'string' && proof.length < 1024) {
        try { refusalProof = JSON.parse(proof); }
        catch { /* telemetry-exempt: unproven post-dispatch refusals remain unknown. */ }
      }
      return { status: response.status, body: parsed, refusalProof };
    } finally { clearTimeout(timer); }
  },
});

/** Read-only, original-host lookup; the main-owned handle supplies epoch and intent. */
export function requestOperationReceipt(fingerprint: string, id: string): Promise<unknown> {
  return operationClient.lookup(fingerprint, id);
}

export interface GitOperationParams {
  operation: string;
  agentId?: string;
  expectedWorktreePath?: string;
  worktreeId?: string;
  path?: string;
  message?: string;
  branch?: string;
  hash?: string;
  file?: string;
  staged?: boolean;
  limit?: number;
  offset?: number;
  base?: string;
  pathScope?: 'repo' | 'cwd';
  counts?: boolean;
  isUntracked?: boolean;
  url?: string;
}

/** A dedicated human settings path; no command epoch retry or mutation resubmission. */
export async function requestAppSettings(fingerprint: string, patch?: RemoteAppSettingsPatch, signal?: AbortSignal): Promise<RemoteAppSettings> {
  const response = await requestSatelliteRaw(fingerprint, {
    method: patch ? 'PATCH' : 'GET', path: '/api/v1/app/settings', timeoutMs: 15_000, maxResponseBytes: 16 * 1024, signal,
    ...(patch && { body: JSON.stringify(patch), headers: { 'content-type': 'application/json' } }),
  });
  if (response.status !== 200) {
    if (response.status === 409) {
      let code: unknown;
      try { code = JSON.parse(response.body.toString('utf8'))?.error; }
      catch { /* telemetry-exempt: a malformed error body is an unconfirmed settings result. */ }
      throw new Error(code === 'settings_committed_connection_changed' ? 'app_settings_committed_connection_changed' : 'app_settings_changed');
    }
    throw new Error(response.status === 404 ? 'app_settings_not_supported' : 'app_settings_unconfirmed');
  }
  const body = parseRemoteAppSettings(JSON.parse(response.body.toString('utf8')));
  if (!body) throw new Error('app_settings_unconfirmed');
  return body;
}

function isValidGitNumstatEntry(value: unknown): value is import('../../shared/types').GitNumstatEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.path === 'string'
    && typeof e.added === 'number'
    && Number.isSafeInteger(e.added)
    && e.added >= 0
    && typeof e.removed === 'number'
    && Number.isSafeInteger(e.removed)
    && e.removed >= 0
    && typeof e.binary === 'boolean'
  );
}

function isValidRemoteWorktreeEntry(value: unknown): value is import('../../shared/remote-worktree').RemoteWorktreeEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.path === 'string'
    && typeof e.label === 'string'
    && typeof e.branch === 'string'
    && typeof e.isBare === 'boolean'
    && (e.worktreeId === undefined || isValidRemoteWorktreeId(e.worktreeId))
    && (e.displayPath === undefined || typeof e.displayPath === 'string')
    && (e.isMain === undefined || typeof e.isMain === 'boolean')
    && (e.agentId === undefined || typeof e.agentId === 'string')
    && (e.agentRoot === undefined || typeof e.agentRoot === 'string')
  );
}

function parseRemoteGitList<T>(
  result: unknown,
  isValidItem: (value: unknown) => value is T,
  errorMessage: string,
): import('../../shared/remote-worktree').RemoteGitListResult<T> {
  // Backward-compatible with older hosts that returned a bare array.
  if (Array.isArray(result)) {
    if (!result.every(isValidItem)) throw new Error(errorMessage);
    return { entries: result, truncated: false };
  }
  if (!result || typeof result !== 'object') throw new Error(errorMessage);
  const { entries, truncated } = result as { entries?: unknown; truncated?: unknown };
  if (
    !Array.isArray(entries)
    || !entries.every(isValidItem)
    || (truncated !== undefined && typeof truncated !== 'boolean')
  ) {
    throw new Error(errorMessage);
  }
  return { entries, truncated: truncated === true };
}

export async function requestGitOperation(
  fingerprint: string,
  projectId: string,
  params: GitOperationParams,
): Promise<unknown> {
  if (params.worktreeId !== undefined) {
    if (params.agentId !== undefined || params.expectedWorktreePath !== undefined) {
      throw new Error('git_target_conflict');
    }
    if (!isValidRemoteWorktreeId(params.worktreeId)) {
      throw new Error('invalid_worktree_id');
    }
  }
  const encodedProjectId = encodeURIComponent(projectId);
  const { operation } = params;
  const reads = ['info', 'log', 'diff', 'show-commit', 'commit-diff', 'branch-changes', 'branch-log', 'branch-file-patch', 'pull-request-info', 'diff-numstat', 'head-sha', 'list-worktrees', 'github-repo'];
  if (reads.includes(operation)) {
    const qs = new URLSearchParams();
    for (const key of ['agentId', 'expectedWorktreePath', 'worktreeId', 'limit', 'offset', 'file', 'staged', 'hash', 'base', 'pathScope', 'counts'] as const) {
      if (params[key] !== undefined) qs.set(key, String(params[key]));
    }
    const q = qs.toString();
    const result = await satelliteHttpsRequest(fingerprint, 'GET', `/api/v1/projects/${encodedProjectId}/git/${operation}${q ? `?${q}` : ''}`);
    if (operation === 'head-sha') {
      const sha = (result as { sha?: unknown } | null)?.sha;
      return typeof sha === 'string' && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
    }
    if (operation === 'github-repo') {
      // Used to build links, so only the "owner/repo" shape is accepted from the host.
      const repo = (result as { repo?: unknown } | null)?.repo;
      return typeof repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : null;
    }
    if (operation === 'diff-numstat') {
      return parseRemoteGitList(result, isValidGitNumstatEntry, 'Invalid git diff-numstat response');
    }
    if (operation === 'list-worktrees') {
      return parseRemoteGitList(result, isValidRemoteWorktreeEntry, 'Invalid git worktrees response');
    }
    // An older host ignores `base` and answers against HEAD: never pass that off as the run's changes.
    if (operation === 'diff' && params.base !== undefined) {
      const used = (result as { base?: unknown } | null)?.base;
      if (typeof used !== 'string' || !used.toLowerCase().startsWith(params.base.toLowerCase())) throw new Error('This computer’s Clubhouse can’t show changes since a run started.');
    }
    return result;
  }
  return operationClient.send(fingerprint, `/api/v1/projects/${encodedProjectId}/git/${operation}`, {
    path: params.path,
    message: params.message,
    branch: params.branch,
    agentId: params.agentId,
    expectedWorktreePath: params.expectedWorktreePath,
    ...(params.worktreeId !== undefined && { worktreeId: params.worktreeId }),
    isUntracked: params.isUntracked,
    url: params.url,
  });
}

// ---------------------------------------------------------------------------
// Session remote proxy (REST)
// ---------------------------------------------------------------------------

/** Resume one host-owned session; a connection change is an unconfirmed action, never a retry. */
export async function requestSessionResume(fingerprint: string, agentId: string, sessionId: string, message?: string): Promise<AgentSessionResumeResult> {
  const sat = satelliteFor(fingerprint);
  const current = sat && captureDetailsRead(sat);
  if (!sat || !current || !current()) throw new Error('The host is offline.');
  const response = await satelliteJson(fingerprint, 'POST', `/api/v1/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}/resume`, { ...(message !== undefined && { message }) });
  if (!current()) throw new Error('The connection changed before the session resume was confirmed. Check the host before retrying.');
  if (response.status !== 200 || !isAgentSessionResumeResult(response.body, agentId, sessionId)) {
    const error = (response.body as { error?: { message?: unknown } } | null)?.error;
    throw new Error(typeof error?.message === 'string' ? error.message : 'The host did not confirm the selected session. Check its state before retrying.');
  }
  return response.body;
}

export async function requestSessionList(
  fingerprint: string,
  agentId: string,
  projectId: string,
  orchestrator?: string,
): Promise<unknown> {
  const qs = new URLSearchParams();
  qs.set('projectId', projectId);
  if (orchestrator) qs.set('orchestrator', orchestrator);
  const sat = satelliteFor(fingerprint);
  const current = sat && captureDetailsRead(sat);
  if (!sat || !current || !current()) throw new Error('The host is offline.');
  const response = await satelliteJson(fingerprint, 'GET', `/api/v1/agents/${encodeURIComponent(agentId)}/sessions?${qs.toString()}`);
  if (!current()) throw new Error('The host connection changed.');
  if (response.status !== 200 || !Array.isArray(response.body)) throw new Error('The host could not list this agent’s sessions.');
  return response.body;
}

export async function requestSessionTranscript(
  fingerprint: string,
  agentId: string,
  sessionId: string,
  projectId: string,
  offset: number,
  limit: number,
  orchestrator?: string,
): Promise<unknown> {
  const qs = new URLSearchParams();
  qs.set('projectId', projectId);
  qs.set('offset', String(offset));
  qs.set('limit', String(limit));
  if (orchestrator) qs.set('orchestrator', orchestrator);
  return satelliteHttpsRequest(fingerprint, 'GET',
    `/api/v1/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}/transcript?${qs.toString()}`);
}

export async function requestSessionSummary(
  fingerprint: string,
  agentId: string,
  sessionId: string,
  projectId: string,
  orchestrator?: string,
): Promise<unknown> {
  const qs = new URLSearchParams();
  qs.set('projectId', projectId);
  if (orchestrator) qs.set('orchestrator', orchestrator);
  return satelliteHttpsRequest(fingerprint, 'GET',
    `/api/v1/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}/summary?${qs.toString()}`);
}

// ---------------------------------------------------------------------------
// Durable agent remote proxy (REST)
// ---------------------------------------------------------------------------

export async function requestCreateDurable(
  fingerprint: string,
  projectId: string,
  params: {
    name: string;
    color: string;
    model?: string;
    useWorktree?: boolean;
    orchestrator?: string;
    freeAgentMode?: boolean;
    mcpIds?: string[];
  },
): Promise<unknown> {
  return satelliteHttpsRequest(fingerprint, 'POST',
    `/api/v1/projects/${encodeURIComponent(projectId)}/agents/durable`, params);
}

export async function requestDeleteDurable(
  fingerprint: string,
  projectId: string,
  agentId: string,
  mode: string,
  helpers?: 'dispose' | 'keep',
): Promise<unknown> {
  // The helper choice (#3199): the satellite asks for one when the agent has helpers.
  return operationClient.send(fingerprint,
    `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/delete`, { mode, ...(helpers && { helpers }) });
}

export async function requestWorktreeStatus(
  fingerprint: string,
  projectId: string,
  agentId: string,
): Promise<unknown> {
  return satelliteHttpsRequest(fingerprint, 'GET',
    `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/worktree-status`);
}

function assertParityId(id: string, label: string): void {
  if (!isValidParityId(id)) throw new Error(`Invalid ${label}`);
}

export async function requestAgentHelpers(
  fingerprint: string,
  projectId: string,
  agentId: string,
  options?: { recursive?: boolean; includeDisposed?: boolean },
): Promise<HelperInProject[]> {
  assertParityId(projectId, 'projectId');
  assertParityId(agentId, 'agentId');
  return await satelliteHttpsRequest(fingerprint, 'GET', agentHelpersPath(projectId, agentId, options)) as HelperInProject[];
}

export async function requestAgentDisposeChecks(
  fingerprint: string,
  projectId: string,
  agentId: string,
): Promise<HelperDisposeChecks> {
  assertParityId(projectId, 'projectId');
  assertParityId(agentId, 'agentId');
  return await satelliteHttpsRequest(fingerprint, 'GET', agentDisposeChecksPath(projectId, agentId)) as HelperDisposeChecks;
}

export async function requestAgentDeleteHelpersPreview(
  fingerprint: string,
  projectId: string,
  agentId: string,
  choice: HelperDeleteChoice,
): Promise<HelperCascadeResult> {
  assertParityId(projectId, 'projectId');
  assertParityId(agentId, 'agentId');
  if (choice !== 'dispose' && choice !== 'keep') throw new Error('Invalid helper delete choice');
  return await satelliteHttpsRequest(fingerprint, 'GET', agentDeleteHelpersPreviewPath(projectId, agentId, choice)) as HelperCascadeResult;
}

export async function requestAgentHelperAccess(
  fingerprint: string,
  projectId: string,
  agentId: string,
  helperProvider?: string,
): Promise<HelperAccessResolution> {
  assertParityId(projectId, 'projectId');
  assertParityId(agentId, 'agentId');
  if (helperProvider !== undefined && !isValidHelperProvider(helperProvider)) throw new Error('Invalid helperProvider');
  return await satelliteHttpsRequest(fingerprint, 'GET', agentHelperAccessPath(projectId, agentId, helperProvider)) as HelperAccessResolution;
}

export async function requestAgentGrants(
  fingerprint: string,
  projectId: string,
  agentId: string,
): Promise<AgentGrantsView> {
  assertParityId(projectId, 'projectId');
  assertParityId(agentId, 'agentId');
  return await satelliteHttpsRequest(fingerprint, 'GET', agentGrantsPath(projectId, agentId)) as AgentGrantsView;
}

export async function requestAgentGrantTools(fingerprint: string): Promise<GrantToolMap> {
  return await satelliteHttpsRequest(fingerprint, 'GET', GRANT_TOOLS_PATH) as GrantToolMap;
}

export async function requestAgentBackupInfo(
  fingerprint: string,
  projectId: string,
): Promise<{ backupAgents: DurableAgentConfig[]; currentCount: number; recoveryRequired?: boolean } | null> {
  assertParityId(projectId, 'projectId');
  return await satelliteHttpsRequest(fingerprint, 'GET', agentBackupPath(projectId)) as
    | { backupAgents: DurableAgentConfig[]; currentCount: number; recoveryRequired?: boolean }
    | null;
}

export async function requestRemoveDisposed(
  fingerprint: string,
  projectId: string,
  agentId: string,
): Promise<DeleteResult> {
  assertParityId(projectId, 'projectId');
  assertParityId(agentId, 'agentId');
  return await satelliteHttpsRequest(fingerprint, 'POST', agentRemoveDisposedPath(projectId, agentId), {}) as DeleteResult;
}

export async function requestRemoveDisposedMany(
  fingerprint: string,
  entries: Array<{ projectId: string; agentId: string }>,
): Promise<RemoveDisposedManyResult> {
  for (const entry of entries) {
    assertParityId(entry.projectId, 'projectId');
    assertParityId(entry.agentId, 'agentId');
  }
  return await satelliteHttpsRequest(fingerprint, 'POST', REMOVE_DISPOSED_MANY_PATH, { entries }) as RemoveDisposedManyResult;
}

export async function requestTurnOffOrchestration(
  fingerprint: string,
  projectId: string,
  agentId: string,
  choice: OrchestrationOffChoice,
  force?: boolean,
): Promise<TurnOffOrchestrationResult> {
  assertParityId(projectId, 'projectId');
  assertParityId(agentId, 'agentId');
  if (choice !== 'keep' && choice !== 'dispose' && choice !== 'cancel') throw new Error('Invalid choice');
  return await satelliteHttpsRequest(
    fingerprint,
    'POST',
    agentTurnOffOrchestrationPath(projectId, agentId),
    { choice, ...(force !== undefined ? { force } : {}) },
  ) as TurnOffOrchestrationResult;
}

export async function requestUpdateSessionName(
  fingerprint: string,
  projectId: string,
  agentId: string,
  sessionId: string,
  friendlyName: string | null,
): Promise<void> {
  assertParityId(projectId, 'projectId');
  assertParityId(agentId, 'agentId');
  if (!isValidParitySessionId(sessionId)) throw new Error('Invalid sessionId');
  if (!isValidFriendlySessionName(friendlyName)) throw new Error('Invalid friendlyName');
  await satelliteHttpsRequest(fingerprint, 'POST', agentSessionNamePath(agentId, sessionId), { projectId, friendlyName });
}

export async function requestSetAgentGrant(
  fingerprint: string,
  projectId: string,
  agentId: string,
  change: Omit<GrantChange, 'by' | 'at'>,
): Promise<AgentGrantsView> {
  assertParityId(projectId, 'projectId');
  assertParityId(agentId, 'agentId');
  return await satelliteHttpsRequest(fingerprint, 'POST', agentGrantsPath(projectId, agentId), {
    action: change.action,
    target: change.target,
    mode: change.mode,
  }) as AgentGrantsView;
}

export async function requestResetAgentGrants(
  fingerprint: string,
  projectId: string,
  agentId: string,
): Promise<AgentGrantsView> {
  assertParityId(projectId, 'projectId');
  assertParityId(agentId, 'agentId');
  return await satelliteHttpsRequest(fingerprint, 'POST', agentGrantsResetPath(projectId, agentId), {}) as AgentGrantsView;
}

export async function requestRestoreFromBackup(
  fingerprint: string,
  projectId: string,
): Promise<{ restoredCount: number; agents: DurableAgentConfig[] }> {
  assertParityId(projectId, 'projectId');
  return await satelliteHttpsRequest(fingerprint, 'POST', agentBackupRestorePath(projectId), {}) as {
    restoredCount: number;
    agents: DurableAgentConfig[];
  };
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export async function requestProjectRepoKeys(
  fingerprint: string,
): Promise<{ repoKeys: Record<string, string>; truncated?: boolean }> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', '/api/v1/projects/repo-keys');
  if (
    !isRecordObject(res)
    || !isRecordObject(res.repoKeys)
    || Object.values(res.repoKeys).some((v) => typeof v !== 'string')
    || (res.truncated !== undefined && typeof res.truncated !== 'boolean')
  ) {
    throw new Error('Invalid project repo-keys response');
  }
  return {
    repoKeys: res.repoKeys as Record<string, string>,
    ...(res.truncated ? { truncated: true } : {}),
  };
}

export async function requestProjectCheckGit(fingerprint: string, projectId: string): Promise<boolean> {
  assertParityId(projectId, 'projectId');
  const res = await satelliteHttpsRequest(fingerprint, 'GET', `/api/v1/projects/${encodeURIComponent(projectId)}/check-git`);
  if (!isRecordObject(res) || typeof res.isGitRepo !== 'boolean') {
    throw new Error('Invalid project check-git response');
  }
  return res.isGitRepo;
}

export async function requestProjectGitInit(fingerprint: string, projectId: string): Promise<boolean> {
  assertParityId(projectId, 'projectId');
  const res = await satelliteHttpsRequest(fingerprint, 'POST', `/api/v1/projects/${encodeURIComponent(projectId)}/git-init`, {});
  if (!isRecordObject(res) || typeof res.ok !== 'boolean') {
    throw new Error('Invalid project git-init response');
  }
  return res.ok;
}

export async function requestProjectReorder(
  fingerprint: string,
  orderedIds: string[],
): Promise<{ projects: import('../../shared/types').Project[]; truncated?: boolean }> {
  for (const id of orderedIds) assertParityId(id, 'projectId');
  const res = await satelliteHttpsRequest(fingerprint, 'POST', '/api/v1/projects/reorder', { orderedIds });
  if (
    !isRecordObject(res)
    || !Array.isArray(res.projects)
    || res.projects.some((p) => !isRecordObject(p) || typeof p.id !== 'string' || typeof p.name !== 'string' || typeof p.path !== 'string')
    || (res.truncated !== undefined && typeof res.truncated !== 'boolean')
  ) {
    throw new Error('Invalid project reorder response');
  }
  return {
    projects: res.projects as import('../../shared/types').Project[],
    ...(res.truncated ? { truncated: true } : {}),
  };
}

export async function requestProjectClubhouseFiles(fingerprint: string, projectId: string): Promise<string[]> {
  assertParityId(projectId, 'projectId');
  const res = await satelliteHttpsRequest(fingerprint, 'GET', `/api/v1/projects/${encodeURIComponent(projectId)}/clubhouse-files`);
  if (!isRecordObject(res) || !Array.isArray(res.files) || res.files.some((entry) => typeof entry !== 'string')) {
    throw new Error('Invalid project clubhouse-files response');
  }
  return res.files as string[];
}

export async function requestProjectStateApply(
  fingerprint: string,
  op: import('../../shared/project-state').ProjectStateOp,
): Promise<import('../../shared/project-state').ProjectState> {
  if ('projectId' in op) assertParityId(op.projectId, 'projectId');
  if ('projectIds' in op) {
    for (const id of op.projectIds) assertParityId(id, 'projectId');
  }
  const res = await satelliteHttpsRequest(fingerprint, 'POST', '/api/v1/projects/state', {
    op,
  });
  if (
    !isRecordObject(res)
    || !isRecordObject(res.state)
    || !Array.isArray(res.state.pinnedProjectIds)
    || !Array.isArray(res.state.inactiveProjectIds)
    || !isRecordObject(res.state.projectActivity)
    || typeof res.state.idleDays !== 'number'
    || !Number.isFinite(res.state.idleDays)
  ) {
    throw new Error('Invalid project state response');
  }
  return res.state as unknown as import('../../shared/project-state').ProjectState;
}

export type { RemoteLaunchWrapperWriteResult };

export async function requestProjectWriteLaunchWrapper(
  fingerprint: string,
  projectId: string,
  wrapper: import('../../shared/types').LaunchWrapperConfig | null,
): Promise<RemoteLaunchWrapperWriteResult> {
  assertParityId(projectId, 'projectId');
  const res = await satelliteHttpsRequest(
    fingerprint,
    'POST',
    `/api/v1/projects/${encodeURIComponent(projectId)}/launch-wrapper`,
    { wrapper },
  );
  if (!isRecordObject(res) || res.ok !== true || typeof res.configured !== 'boolean' || 'env' in res) {
    throw new Error('Invalid project write-launch-wrapper response');
  }
  if (!res.configured) {
    return { configured: false };
  }
  if (
    typeof res.binary !== 'string'
    || typeof res.separator !== 'string'
    || !Array.isArray(res.envNames)
    || res.envNames.some((n) => typeof n !== 'string')
    || typeof res.hasEnv !== 'boolean'
  ) {
    throw new Error('Invalid project write-launch-wrapper response');
  }
  return {
    configured: true,
    binary: res.binary,
    separator: res.separator,
    envNames: res.envNames as string[],
    hasEnv: res.hasEnv,
  };
}

export async function requestProjectWriteMcpCatalog(
  fingerprint: string,
  projectId: string,
  catalog: import('../../shared/types').McpCatalogEntry[],
): Promise<{ count: number }> {
  assertParityId(projectId, 'projectId');
  if (!isLaunchCatalog(catalog)) throw new Error('Invalid MCP catalog');
  const res = await satelliteHttpsRequest(
    fingerprint,
    'POST',
    `/api/v1/projects/${encodeURIComponent(projectId)}/mcp-catalog`,
    { catalog },
  );
  if (!isRecordObject(res) || res.ok !== true || typeof res.count !== 'number' || !Number.isInteger(res.count) || res.count < 0) {
    throw new Error('Invalid project write-mcp-catalog response');
  }
  return { count: res.count };
}

export async function requestProjectWriteDefaultMcps(
  fingerprint: string,
  projectId: string,
  mcpIds: string[],
): Promise<string[]> {
  assertParityId(projectId, 'projectId');
  if (!isLaunchCatalogIds(mcpIds)) throw new Error('Invalid default MCP IDs');
  const res = await satelliteHttpsRequest(
    fingerprint,
    'POST',
    `/api/v1/projects/${encodeURIComponent(projectId)}/default-mcps`,
    { mcpIds },
  );
  if (!isRecordObject(res) || res.ok !== true || !Array.isArray(res.mcpIds) || res.mcpIds.some((id) => typeof id !== 'string')) {
    throw new Error('Invalid project write-default-mcps response');
  }
  return res.mcpIds as string[];
}

function isStringMatrix(value: unknown): value is string[][] {
  return Array.isArray(value) && value.every((group) => Array.isArray(group) && group.every((entry) => typeof entry === 'string'));
}

export async function requestProjectLinksApply(
  fingerprint: string,
  op: ProjectLinksOp,
): Promise<ProjectLinksView> {
  const parsed = parseProjectLinksOp(op);
  const res = await satelliteHttpsRequest(fingerprint, 'POST', '/api/v1/projects/links', { op: parsed });
  if (
    !isRecordObject(res)
    || !isRecordObject(res.view)
    || typeof res.view.revision !== 'number'
    || !Number.isFinite(res.view.revision)
    || !isStringMatrix(res.view.links)
    || !Array.isArray(res.view.keptSeparate)
    || res.view.keptSeparate.some((entry) => typeof entry !== 'string')
    || (res.view.inactive !== undefined && !isStringMatrix(res.view.inactive))
  ) {
    throw new Error('Invalid project links response');
  }
  return res.view as unknown as ProjectLinksView;
}

export async function requestProjectReset(
  fingerprint: string,
  projectId: string,
  confirmName: string,
): Promise<boolean> {
  assertParityId(projectId, 'projectId');
  if (typeof confirmName !== 'string' || confirmName.length === 0 || confirmName.length > 256 || confirmName.includes('\0')) {
    throw new Error('Invalid project reset confirmation');
  }
  const res = await satelliteHttpsRequest(
    fingerprint,
    'POST',
    `/api/v1/projects/${encodeURIComponent(projectId)}/reset`,
    { confirmName },
  );
  if (!isRecordObject(res) || typeof res.ok !== 'boolean') {
    throw new Error('Invalid project reset response');
  }
  return res.ok;
}

export async function requestProjectImportRetireReview(
  fingerprint: string,
  agentId: string,
  importId: string,
  destination: string,
): Promise<ImportUserResult<ImportRetirementReview>> {
  if (
    typeof agentId !== 'string' || agentId.length === 0 || agentId.length > 200
    || typeof importId !== 'string' || importId.length === 0 || importId.length > 200
    || typeof destination !== 'string' || destination.length === 0 || destination.length > 4096
  ) {
    throw new Error('Invalid import retirement review request');
  }
  const res = await satelliteHttpsRequest(
    fingerprint,
    'POST',
    '/api/v1/projects/imports/retire-review',
    { agentId, importId, destination },
  );
  if (!isRecordObject(res) || typeof res.ok !== 'boolean') {
    throw new Error('Invalid project import-retire-review response');
  }
  if (!res.ok) {
    if (typeof res.reason !== 'string' || typeof res.message !== 'string') {
      throw new Error('Invalid project import-retire-review response');
    }
    return { ok: false, reason: res.reason, message: res.message };
  }
  const value = res.value;
  if (
    !isRecordObject(value)
    || typeof value.id !== 'string'
    || typeof value.importId !== 'string'
    || typeof value.agentId !== 'string'
    || typeof value.destination !== 'string'
    || !isRecordObject(value.outcome)
    || typeof value.outcome.phase !== 'string'
  ) {
    throw new Error('Invalid project import-retire-review response');
  }
  return { ok: true, value: value as unknown as ImportRetirementReview };
}

export async function requestProjectImportRetire(
  fingerprint: string,
  reviewId: string,
): Promise<ImportUserResult<ImportStatus>> {
  if (typeof reviewId !== 'string' || reviewId.length === 0 || reviewId.length > 200) {
    throw new Error('Invalid import retirement confirmation');
  }
  const res = await satelliteHttpsRequest(
    fingerprint,
    'POST',
    '/api/v1/projects/imports/retire',
    { reviewId },
  );
  if (!isRecordObject(res) || typeof res.ok !== 'boolean') {
    throw new Error('Invalid project import-retire response');
  }
  if (!res.ok) {
    if (typeof res.reason !== 'string' || typeof res.message !== 'string') {
      throw new Error('Invalid project import-retire response');
    }
    return { ok: false, reason: res.reason, message: res.message };
  }
  const value = res.value;
  if (
    !isRecordObject(value)
    || typeof value.id !== 'string'
    || !isRecordObject(value.plan)
    || typeof value.phase !== 'string'
    || typeof value.recovery !== 'string'
  ) {
    throw new Error('Invalid project import-retire response');
  }
  return { ok: true, value: value as unknown as ImportStatus };
}

// Remote app settings and logging parity (#4140, #4674)

function isPlainRecordValue(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function assertRevisionField(value: unknown, label: string): asserts value is Record<string, unknown> & { revision: string } {
  if (!isPlainRecordValue(value) || typeof value.revision !== 'string') {
    throw new Error(`Invalid ${label} response`);
  }
}

const VALID_FEEDBACK_ACCESS_STATES = new Set<string>([
  'disconnected', 'checking', 'connecting', 'connected', 'offline', 'stopped', 'disconnecting',
  'expired', 'access-required', 'connection-uncertain', 'enrollment-response-rejected', 'storage-unavailable', 'migration-required',
]);
const VALID_FEEDBACK_NOTICES = new Set<string>([
  'expired', 'access-required', 'connection-uncertain', 'enrollment-response-rejected', 'migration-required',
]);
const VALID_FEEDBACK_HELD_CODES = new Set<string>(['stale-release', 'not-enrolled', 'storage-unavailable']);

function isValidFeedbackStatusShape(value: unknown): value is FeedbackStatus {
  if (!isPlainRecordValue(value)) return false;
  if (
    typeof value.started !== 'boolean'
    || typeof value.state !== 'string' || !VALID_FEEDBACK_ACCESS_STATES.has(value.state)
    || typeof value.connected !== 'boolean'
    || typeof value.enrolled !== 'boolean'
    || typeof value.canCapture !== 'boolean'
    || (value.notice !== null && (typeof value.notice !== 'string' || !VALID_FEEDBACK_NOTICES.has(value.notice)))
    || (value.expiresAt !== null && typeof value.expiresAt !== 'string')
  ) {
    return false;
  }
  const storage = value.storage;
  if (!isPlainRecordValue(storage) || typeof storage.available !== 'boolean') return false;
  if (!storage.available && typeof storage.reason !== 'string') return false;
  const outbox = value.outbox;
  if (
    !isPlainRecordValue(outbox)
    || typeof outbox.state !== 'string'
    || typeof outbox.pending !== 'number'
    || typeof outbox.blocked !== 'number'
    || (outbox.correlationWaiting !== undefined && typeof outbox.correlationWaiting !== 'number')
    || typeof outbox.heldForEnrollment !== 'number'
    || typeof outbox.heldBytes !== 'number'
    || typeof outbox.heldUnreadable !== 'number'
    || typeof outbox.heldUnreadableBytes !== 'number'
    || (outbox.releaseToken !== null && typeof outbox.releaseToken !== 'string')
    || (outbox.clearToken !== null && typeof outbox.clearToken !== 'string')
    || typeof outbox.bytes !== 'number'
    || typeof outbox.maxItems !== 'number'
    || typeof outbox.maxBytes !== 'number'
  ) {
    return false;
  }
  if (!Array.isArray(value.received) || !value.received.every((id) => typeof id === 'string')) return false;
  return true;
}

function assertValidLoggingSettingsResponse(res: unknown): RemoteLoggingSettingsResponse {
  assertRevisionField(res, 'logging settings');
  if (!isPlainRecordValue(res.settings)) throw new Error('Invalid logging settings response');
  return res as unknown as RemoteLoggingSettingsResponse;
}

function assertValidThemeResponse(res: unknown): RemoteThemeResponse {
  assertRevisionField(res, 'theme');
  if (
    !isPlainRecordValue(res.settings)
    || typeof res.settings.themeId !== 'string'
    || !Array.isArray(res.availableThemes)
    || (res.truncated !== undefined && typeof res.truncated !== 'boolean')
  ) {
    throw new Error('Invalid theme response');
  }
  const out = res as unknown as RemoteThemeResponse;
  return out.truncated === true
    ? { settings: out.settings, availableThemes: out.availableThemes, revision: out.revision, truncated: true }
    : { settings: out.settings, availableThemes: out.availableThemes, revision: out.revision };
}

function assertValidOrchestratorSettingsResponse(res: unknown): RemoteOrchestratorSettingsResponse {
  assertRevisionField(res, 'orchestrator settings');
  if (
    !isPlainRecordValue(res.settings)
    || !Array.isArray(res.settings.enabled)
    || !Array.isArray(res.registeredProviders)
  ) {
    throw new Error('Invalid orchestrator settings response');
  }
  return res as unknown as RemoteOrchestratorSettingsResponse;
}

function assertValidHeadlessSettingsResponse(res: unknown): RemoteHeadlessSettingsResponse {
  assertRevisionField(res, 'headless settings');
  if (
    (res.defaultMode !== 'headless' && res.defaultMode !== 'interactive')
    || !isPlainRecordValue(res.projectOverridesById)
  ) {
    throw new Error('Invalid headless settings response');
  }
  return res as unknown as RemoteHeadlessSettingsResponse;
}

function assertValidOrchestrationSettingsResponse(res: unknown): RemoteOrchestrationSettingsResponse {
  assertRevisionField(res, 'orchestration settings');
  if (!isPlainRecordValue(res.settings) || typeof res.settings.globalHelperCap !== 'number') {
    throw new Error('Invalid orchestration settings response');
  }
  return res as unknown as RemoteOrchestrationSettingsResponse;
}

function assertValidSessionSettingsResponse(res: unknown): RemoteSessionSettingsResponse {
  assertRevisionField(res, 'session settings');
  if (typeof res.promptForName !== 'boolean' || !isPlainRecordValue(res.projectOverridesById)) {
    throw new Error('Invalid session settings response');
  }
  return res as unknown as RemoteSessionSettingsResponse;
}

function assertValidDefaultAccessResponse(res: unknown): RemoteDefaultAccessResponse {
  assertRevisionField(res, 'default access');
  if (typeof res.level !== 'string') throw new Error('Invalid default access response');
  return res as unknown as RemoteDefaultAccessResponse;
}

export async function requestAppLoggingSettings(fingerprint: string): Promise<RemoteLoggingSettingsResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', APP_LOGGING_SETTINGS_PATH);
  return assertValidLoggingSettingsResponse(res);
}

export async function requestSaveAppLoggingSettings(
  fingerprint: string,
  patch: RemoteLoggingSettingsPatch,
): Promise<RemoteLoggingSettingsResponse> {
  if (!isValidAppParityRevision(patch.expectedRevision)) throw new Error('Invalid expectedRevision');
  const res = await satelliteHttpsRequest(
    fingerprint,
    'PATCH',
    APP_LOGGING_SETTINGS_PATH,
    patch as unknown as Record<string, unknown>,
  );
  return assertValidLoggingSettingsResponse(res);
}

export async function requestAppLoggingNamespaces(fingerprint: string): Promise<RemoteLoggingNamespacesResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', APP_LOGGING_NAMESPACES_PATH);
  if (
    !isPlainRecordValue(res)
    || !Array.isArray(res.namespaces)
    || !res.namespaces.every((n) => typeof n === 'string')
    || (res.truncated !== undefined && typeof res.truncated !== 'boolean')
  ) {
    throw new Error('Invalid logging namespaces response');
  }
  return res.truncated === true
    ? { namespaces: res.namespaces as string[], truncated: true }
    : { namespaces: res.namespaces as string[] };
}

export async function requestAppTheme(fingerprint: string): Promise<RemoteThemeResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', APP_THEME_PATH);
  return assertValidThemeResponse(res);
}

export async function requestAppOrchestratorSettings(fingerprint: string): Promise<RemoteOrchestratorSettingsResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', APP_ORCHESTRATORS_PATH);
  return assertValidOrchestratorSettingsResponse(res);
}

export async function requestAppHeadlessSettings(fingerprint: string): Promise<RemoteHeadlessSettingsResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', APP_HEADLESS_SETTINGS_PATH);
  return assertValidHeadlessSettingsResponse(res);
}

export async function requestAppOrchestrationSettings(fingerprint: string): Promise<RemoteOrchestrationSettingsResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', APP_ORCHESTRATION_SETTINGS_PATH);
  return assertValidOrchestrationSettingsResponse(res);
}

export async function requestAppSessionSettings(fingerprint: string): Promise<RemoteSessionSettingsResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', APP_SESSION_SETTINGS_PATH);
  return assertValidSessionSettingsResponse(res);
}

export async function requestAppExperimentalSettings(fingerprint: string): Promise<RemoteExperimentalSettingsResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', APP_EXPERIMENTAL_SETTINGS_PATH);
  assertRevisionField(res, 'experimental settings');
  if (
    !isPlainRecordValue(res.settings)
    || typeof res.unreadable !== 'boolean'
    || typeof res.previewEligible !== 'boolean'
  ) {
    throw new Error('Invalid experimental settings response');
  }
  return res as unknown as RemoteExperimentalSettingsResponse;
}

export async function requestAppUsageSummary(
  fingerprint: string,
  days: UsageSummaryDays,
  options?: UsageSummaryOptions,
): Promise<UsageSummary> {
  if (!(USAGE_SUMMARY_DAYS as readonly number[]).includes(days)) throw new Error('days must be 1 or 7');
  const res = await satelliteHttpsRequest(fingerprint, 'GET', appUsageSummaryPath(days, options));
  if (!isPlainRecordValue(res) || !Array.isArray(res.providers)) {
    throw new Error('Invalid usage summary response');
  }
  return res as unknown as UsageSummary;
}

export async function requestAppSoundPacks(fingerprint: string): Promise<RemoteSoundPacksResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', APP_SOUND_PACKS_PATH);
  if (
    !isPlainRecordValue(res)
    || !Array.isArray(res.packs)
    || (res.truncated !== undefined && typeof res.truncated !== 'boolean')
  ) {
    throw new Error('Invalid sound packs response');
  }
  return res.truncated === true
    ? { packs: res.packs as RemoteSoundPacksResponse['packs'], truncated: true }
    : { packs: res.packs as RemoteSoundPacksResponse['packs'] };
}

export async function requestAppUpdateStatus(fingerprint: string): Promise<RemoteUpdateStatusResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', APP_UPDATE_STATUS_PATH);
  if (!isPlainRecordValue(res) || typeof res.state !== 'string' || typeof res.currentVersion !== 'string') {
    throw new Error('Invalid update status response');
  }
  return res as unknown as RemoteUpdateStatusResponse;
}

export async function requestSaveAppTheme(
  fingerprint: string,
  input: RemoteThemeSaveRequest,
): Promise<RemoteThemeResponse> {
  if (!isValidAppParityRevision(input.expectedRevision)) throw new Error('Invalid expectedRevision');
  const res = await satelliteHttpsRequest(
    fingerprint,
    'POST',
    APP_THEME_PATH,
    input as unknown as Record<string, unknown>,
  );
  return assertValidThemeResponse(res);
}

export async function requestSaveAppOrchestratorSettings(
  fingerprint: string,
  patch: RemoteOrchestratorSettingsPatch,
): Promise<RemoteOrchestratorSettingsResponse> {
  if (!isValidAppParityRevision(patch.expectedRevision)) throw new Error('Invalid expectedRevision');
  const res = await satelliteHttpsRequest(
    fingerprint,
    'PATCH',
    APP_ORCHESTRATORS_PATH,
    patch as unknown as Record<string, unknown>,
  );
  return assertValidOrchestratorSettingsResponse(res);
}

export async function requestSetAppOrchestratorHookServer(
  fingerprint: string,
  input: RemoteOrchestratorHookServerRequest,
): Promise<RemoteOrchestratorSettingsResponse> {
  if (!isValidAppParityRevision(input.expectedRevision)) throw new Error('Invalid expectedRevision');
  const res = await satelliteHttpsRequest(
    fingerprint,
    'POST',
    APP_ORCHESTRATORS_HOOK_SERVER_PATH,
    input as unknown as Record<string, unknown>,
  );
  return assertValidOrchestratorSettingsResponse(res);
}

export async function requestSaveAppHeadlessSettings(
  fingerprint: string,
  patch: RemoteHeadlessSettingsPatch,
): Promise<RemoteHeadlessSettingsResponse> {
  if (!isValidAppParityRevision(patch.expectedRevision)) throw new Error('Invalid expectedRevision');
  const res = await satelliteHttpsRequest(
    fingerprint,
    'PATCH',
    APP_HEADLESS_SETTINGS_PATH,
    patch as unknown as Record<string, unknown>,
  );
  return assertValidHeadlessSettingsResponse(res);
}

export async function requestAppDefaultAccess(fingerprint: string): Promise<RemoteDefaultAccessResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', APP_DEFAULT_ACCESS_PATH);
  return assertValidDefaultAccessResponse(res);
}

export async function requestSetAppDefaultAccess(
  fingerprint: string,
  input: RemoteDefaultAccessRequest,
): Promise<RemoteDefaultAccessResponse> {
  if (!isValidAppParityRevision(input.expectedRevision)) throw new Error('Invalid expectedRevision');
  const res = await satelliteHttpsRequest(
    fingerprint,
    'POST',
    APP_DEFAULT_ACCESS_PATH,
    input as unknown as Record<string, unknown>,
  );
  return assertValidDefaultAccessResponse(res);
}

export async function requestSaveAppOrchestrationSettings(
  fingerprint: string,
  patch: RemoteOrchestrationSettingsPatch,
): Promise<RemoteOrchestrationSettingsResponse> {
  if (!isValidAppParityRevision(patch.expectedRevision)) throw new Error('Invalid expectedRevision');
  const res = await satelliteHttpsRequest(
    fingerprint,
    'PATCH',
    APP_ORCHESTRATION_SETTINGS_PATH,
    patch as unknown as Record<string, unknown>,
  );
  return assertValidOrchestrationSettingsResponse(res);
}

export async function requestSaveAppSessionSettings(
  fingerprint: string,
  patch: RemoteSessionSettingsPatch,
): Promise<RemoteSessionSettingsResponse> {
  if (!isValidAppParityRevision(patch.expectedRevision)) throw new Error('Invalid expectedRevision');
  const res = await satelliteHttpsRequest(
    fingerprint,
    'PATCH',
    APP_SESSION_SETTINGS_PATH,
    patch as unknown as Record<string, unknown>,
  );
  return assertValidSessionSettingsResponse(res);
}

export async function requestDeleteAppSoundPack(
  fingerprint: string,
  packId: string,
): Promise<RemoteDeleteSoundPackResponse> {
  if (!isValidSoundPackId(packId) || packId.startsWith('plugin:')) throw new Error('Invalid packId');
  const res = await satelliteHttpsRequest(fingerprint, 'DELETE', appSoundPackDeletePath(packId));
  if (!isPlainRecordValue(res) || res.deleted !== true || typeof res.packId !== 'string') {
    throw new Error('Invalid sound pack delete response');
  }
  return { deleted: true, packId: res.packId };
}

export async function requestAppFeedbackStatus(fingerprint: string): Promise<FeedbackStatus> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', APP_FEEDBACK_STATUS_PATH);
  if (!isValidFeedbackStatusShape(res)) {
    throw new Error('Invalid feedback status response');
  }
  return res;
}

export async function requestConnectAppFeedback(
  fingerprint: string,
  invitation: string,
): Promise<FeedbackConnectResult> {
  if (!isValidFeedbackInvitation(invitation)) throw new Error('Invalid invitation');
  const res = await satelliteHttpsRequest(fingerprint, 'POST', APP_FEEDBACK_CONNECT_PATH, { invitation });
  if (
    !isPlainRecordValue(res)
    || typeof res.connected !== 'boolean'
    || !isValidFeedbackStatusShape(res.status)
  ) {
    throw new Error('Invalid feedback connect response');
  }
  return {
    connected: res.connected,
    status: res.status,
  };
}

export async function requestDisconnectAppFeedback(fingerprint: string): Promise<FeedbackDisconnectResult> {
  const res = await satelliteHttpsRequest(fingerprint, 'POST', APP_FEEDBACK_DISCONNECT_PATH, {});
  if (
    !isPlainRecordValue(res)
    || typeof res.forgotten !== 'boolean'
    || (res.revoked !== null && typeof res.revoked !== 'boolean')
    || !isValidFeedbackStatusShape(res.status)
  ) {
    throw new Error('Invalid feedback disconnect response');
  }
  return {
    forgotten: res.forgotten,
    revoked: typeof res.revoked === 'boolean' ? res.revoked : null,
    status: res.status,
  };
}

export async function requestReleaseHeldAppFeedback(
  fingerprint: string,
  releaseToken: string,
): Promise<FeedbackHeldReleaseResult> {
  if (!isValidFeedbackHeldToken(releaseToken)) throw new Error('Invalid releaseToken');
  const res = await satelliteHttpsRequest(fingerprint, 'POST', APP_FEEDBACK_HELD_RELEASE_PATH, { releaseToken });
  if (
    !isPlainRecordValue(res)
    || typeof res.released !== 'number'
    || typeof res.remaining !== 'number'
    || typeof res.failed !== 'number'
    || (res.code !== undefined && (typeof res.code !== 'string' || !VALID_FEEDBACK_HELD_CODES.has(res.code)))
    || !isValidFeedbackStatusShape(res.status)
  ) {
    throw new Error('Invalid feedback release-held response');
  }
  return {
    released: res.released,
    remaining: res.remaining,
    failed: res.failed,
    ...(res.code !== undefined && { code: res.code as FeedbackHeldReleaseResult['code'] }),
    status: res.status,
  };
}

export async function requestClearHeldAppFeedback(
  fingerprint: string,
  clearToken: string,
): Promise<FeedbackHeldClearResult> {
  if (!isValidFeedbackHeldToken(clearToken)) throw new Error('Invalid clearToken');
  const res = await satelliteHttpsRequest(fingerprint, 'POST', APP_FEEDBACK_HELD_CLEAR_PATH, { clearToken });
  if (
    !isPlainRecordValue(res)
    || typeof res.cleared !== 'number'
    || typeof res.remaining !== 'number'
    || typeof res.failed !== 'number'
    || (res.code !== undefined && (typeof res.code !== 'string' || !VALID_FEEDBACK_HELD_CODES.has(res.code)))
    || !isValidFeedbackStatusShape(res.status)
  ) {
    throw new Error('Invalid feedback clear-held response');
  }
  return {
    cleared: res.cleared,
    remaining: res.remaining,
    failed: res.failed,
    ...(res.code !== undefined && { code: res.code as FeedbackHeldClearResult['code'] }),
    status: res.status,
  };
}

// Remote telemetry settings & backfill parity (#4665)

const VALID_TELEMETRY_HEALTH_STATES = new Set(['off', 'pending', 'ok', 'failing', 'error']);
const VALID_TELEMETRY_CONFIRMATIONS = new Set<TelemetryConfirmation>(['consent', 'destination', 'weak_storage']);
const VALID_BACKFILL_STATES = new Set(['running', 'done', 'failed', 'cancelled']);

function parseRemoteTelemetryStatusShape(value: unknown): RemoteTelemetryStatus | null {
  if (!isPlainRecordValue(value)) return null;
  if (
    typeof value.exportPaused !== 'boolean'
    || typeof value.enabled !== 'boolean'
    || typeof value.running !== 'boolean'
    || !Array.isArray(value.destinations)
    || typeof value.sampleRate !== 'number'
    || !Number.isFinite(value.sampleRate)
    || !isPlainRecordValue(value.azure)
    || typeof value.azure.configured !== 'boolean'
    || !isPlainRecordValue(value.otlp)
    || typeof value.otlp.configured !== 'boolean'
    || (value.otlp.temporality !== 'cumulative' && value.otlp.temporality !== 'delta')
    || typeof value.consentAccepted !== 'boolean'
    || (value.secureStorage !== 'available' && value.secureStorage !== 'weak' && value.secureStorage !== 'unavailable')
    || typeof value.weakStorageAccepted !== 'boolean'
    || typeof value.offlineItems !== 'number'
    || !Number.isSafeInteger(value.offlineItems)
    || value.offlineItems < 0
    || (value.installId !== undefined && typeof value.installId !== 'string')
    || (value.lastError !== undefined && typeof value.lastError !== 'string')
  ) {
    return null;
  }
  const destinations: RemoteTelemetryDestinationStatus[] = [];
  for (const entry of value.destinations) {
    if (!isPlainRecordValue(entry)) return null;
    if (
      typeof entry.id !== 'string'
      || !isValidTelemetryDestinationKind(entry.kind)
      || typeof entry.label !== 'string'
      || typeof entry.enabled !== 'boolean'
      || typeof entry.level !== 'string'
      || !TELEMETRY_LEVELS.includes(entry.level as TelemetryLevel)
      || typeof entry.preset !== 'string'
      || !(TELEMETRY_FILTER_PRESETS as readonly string[]).includes(entry.preset)
      || typeof entry.configured !== 'boolean'
      || typeof entry.active !== 'boolean'
      || typeof entry.offlineQueue !== 'boolean'
      || !isPlainRecordValue(entry.health)
      || typeof entry.health.state !== 'string'
      || !VALID_TELEMETRY_HEALTH_STATES.has(entry.health.state)
      || (entry.health.lastSuccessAt !== undefined && (typeof entry.health.lastSuccessAt !== 'number' || !Number.isFinite(entry.health.lastSuccessAt)))
      || (entry.health.lastFailureAt !== undefined && (typeof entry.health.lastFailureAt !== 'number' || !Number.isFinite(entry.health.lastFailureAt)))
      || (entry.health.message !== undefined && typeof entry.health.message !== 'string')
      || (entry.userOff !== undefined && typeof entry.userOff !== 'boolean')
    ) {
      return null;
    }
    destinations.push({
      id: entry.id,
      kind: entry.kind,
      label: entry.label,
      enabled: entry.enabled,
      level: entry.level as TelemetryLevel,
      preset: entry.preset as RemoteTelemetryDestinationStatus['preset'],
      configured: entry.configured,
      active: entry.active,
      health: {
        state: entry.health.state as RemoteTelemetryDestinationStatus['health']['state'],
        ...(typeof entry.health.lastSuccessAt === 'number' ? { lastSuccessAt: entry.health.lastSuccessAt } : {}),
        ...(typeof entry.health.lastFailureAt === 'number' ? { lastFailureAt: entry.health.lastFailureAt } : {}),
        ...(typeof entry.health.message === 'string' ? { message: entry.health.message } : {}),
      },
      offlineQueue: entry.offlineQueue,
      ...(typeof entry.userOff === 'boolean' ? { userOff: entry.userOff } : {}),
    });
  }
  return {
    exportPaused: value.exportPaused,
    enabled: value.enabled,
    running: value.running,
    destinations,
    sampleRate: value.sampleRate,
    azure: { configured: value.azure.configured },
    otlp: { configured: value.otlp.configured, temporality: value.otlp.temporality },
    ...(typeof value.installId === 'string' ? { installId: value.installId } : {}),
    consentAccepted: value.consentAccepted,
    secureStorage: value.secureStorage,
    weakStorageAccepted: value.weakStorageAccepted,
    offlineItems: value.offlineItems,
    ...(typeof value.lastError === 'string' ? { lastError: value.lastError } : {}),
  };
}

function parseRemoteTelemetryActionResultShape(value: unknown): RemoteTelemetryActionResult | null {
  if (!isPlainRecordValue(value)) return null;
  const status = parseRemoteTelemetryStatusShape(value.status);
  if (!status) return null;
  if (value.ok === true) return { ok: true, status };
  if (value.ok === false && typeof value.reason === 'string' && typeof value.message === 'string') {
    return { ok: false, reason: value.reason, message: value.message, status };
  }
  return null;
}

function parseRemoteTelemetryEnableResultShape(value: unknown): RemoteTelemetryEnableResult | null {
  if (!isPlainRecordValue(value)) return null;
  const status = parseRemoteTelemetryStatusShape(value.status);
  if (!status) return null;
  if (value.ok === true) return { ok: true, status };
  if (value.ok === false && value.reason === 'needs_confirmation' && Array.isArray(value.needs)) {
    const needs = value.needs;
    if (!needs.every((n) => typeof n === 'string' && VALID_TELEMETRY_CONFIRMATIONS.has(n as TelemetryConfirmation))) {
      return null;
    }
    return { ok: false, reason: 'needs_confirmation', needs: needs as TelemetryConfirmation[], status };
  }
  return parseRemoteTelemetryActionResultShape(value);
}

function parseBackfillOfferShape(value: unknown): BackfillOffer | null | undefined {
  if (value === null) return null;
  if (!isPlainRecordValue(value)) return undefined;
  if (
    !isValidTelemetryDestinationKind(value.destinationId)
    || typeof value.until !== 'number' || !Number.isFinite(value.until)
    || typeof value.oldest !== 'number' || !Number.isFinite(value.oldest)
    || typeof value.days !== 'number' || !Number.isFinite(value.days)
    || typeof value.bytes !== 'number' || !Number.isFinite(value.bytes)
    || (value.resuming !== undefined && typeof value.resuming !== 'boolean')
  ) {
    return undefined;
  }
  return {
    destinationId: value.destinationId,
    until: value.until,
    oldest: value.oldest,
    days: value.days,
    bytes: value.bytes,
    ...(value.resuming === true ? { resuming: true } : {}),
  };
}

function parseBackfillStatusShape(value: unknown): BackfillStatus | null | undefined {
  if (value === null) return null;
  if (!isPlainRecordValue(value)) return undefined;
  if (
    !isValidTelemetryDestinationKind(value.destinationId)
    || typeof value.state !== 'string' || !VALID_BACKFILL_STATES.has(value.state)
    || typeof value.spans !== 'number' || !Number.isFinite(value.spans)
    || typeof value.logs !== 'number' || !Number.isFinite(value.logs)
    || typeof value.metricPoints !== 'number' || !Number.isFinite(value.metricPoints)
    || typeof value.filtered !== 'number' || !Number.isFinite(value.filtered)
    || typeof value.runsDone !== 'number' || !Number.isFinite(value.runsDone)
    || typeof value.runsTotal !== 'number' || !Number.isFinite(value.runsTotal)
    || (value.reason !== undefined && typeof value.reason !== 'string')
  ) {
    return undefined;
  }
  return {
    destinationId: value.destinationId,
    state: value.state as BackfillStatus['state'],
    spans: value.spans,
    logs: value.logs,
    metricPoints: value.metricPoints,
    filtered: value.filtered,
    runsDone: value.runsDone,
    runsTotal: value.runsTotal,
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
  };
}

function validateTelemetrySaveAck(ack: unknown): RemoteTelemetrySaveAcknowledgements | undefined {
  if (ack === undefined) return undefined;
  if (!isPlainRecordValue(ack)) throw new Error('Invalid telemetry acknowledgements');
  const out: RemoteTelemetrySaveAcknowledgements = {};
  for (const [k, v] of Object.entries(ack)) {
    if (k === 'host') {
      if (typeof v !== 'string' || v.length === 0 || Buffer.byteLength(v, 'utf8') > MAX_TELEMETRY_ACK_HOST_BYTES) {
        throw new Error('Invalid telemetry acknowledgements');
      }
      out.host = v;
    } else if (k === 'weakStorage') {
      if (typeof v !== 'boolean') throw new Error('Invalid telemetry acknowledgements');
      out.weakStorage = v;
    } else {
      throw new Error('Invalid telemetry acknowledgements');
    }
  }
  return out;
}

export async function requestAppTelemetryStatus(fingerprint: string): Promise<RemoteTelemetryStatus> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', TELEMETRY_STATUS_PATH);
  if (!isPlainRecordValue(res)) throw new Error('Invalid telemetry status response');
  const status = parseRemoteTelemetryStatusShape(res.status);
  if (!status) throw new Error('Invalid telemetry status response');
  return status;
}

export async function requestAppTelemetrySaveAzure(
  fingerprint: string,
  connectionString: string,
  ack?: RemoteTelemetrySaveAcknowledgements,
): Promise<RemoteTelemetryEnableResult> {
  if (
    typeof connectionString !== 'string'
    || connectionString.trim().length === 0
    || Buffer.byteLength(connectionString, 'utf8') > MAX_AZURE_CONNECTION_STRING_BYTES
  ) {
    throw new Error('Invalid Azure connection string');
  }
  const cleanAck = validateTelemetrySaveAck(ack);
  const body = cleanAck !== undefined ? { connectionString, ack: cleanAck } : { connectionString };
  const res = await satelliteHttpsRequest(fingerprint, 'POST', TELEMETRY_SAVE_AZURE_PATH, body);
  const parsed = parseRemoteTelemetryEnableResultShape(res);
  if (!parsed) throw new Error('Invalid telemetry save-azure response');
  return parsed;
}

export async function requestAppTelemetryClearAzure(fingerprint: string): Promise<RemoteTelemetryActionResult> {
  const res = await satelliteHttpsRequest(fingerprint, 'POST', TELEMETRY_CLEAR_AZURE_PATH, {});
  const parsed = parseRemoteTelemetryActionResultShape(res);
  if (!parsed) throw new Error('Invalid telemetry clear-azure response');
  return parsed;
}

export async function requestAppTelemetrySaveOtlp(
  fingerprint: string,
  input: RemoteTelemetryOtlpConfigInput,
  ack?: RemoteTelemetrySaveAcknowledgements,
): Promise<RemoteTelemetryEnableResult> {
  if (
    !isPlainRecordValue(input)
    || typeof input.endpoint !== 'string'
    || input.endpoint.trim().length === 0
    || Buffer.byteLength(input.endpoint, 'utf8') > MAX_OTLP_ENDPOINT_BYTES
    || !Array.isArray(input.headers)
    || input.headers.length > MAX_OTLP_HEADERS
  ) {
    throw new Error('Invalid OTLP configuration');
  }
  const cleanHeaders: Array<{ name: string; value: string }> = [];
  for (const h of input.headers) {
    if (
      !isPlainRecordValue(h)
      || Object.keys(h).some((k) => k !== 'name' && k !== 'value')
      || typeof h.name !== 'string'
      || Buffer.byteLength(h.name, 'utf8') > MAX_OTLP_HEADER_NAME_BYTES
      || typeof h.value !== 'string'
      || Buffer.byteLength(h.value, 'utf8') > MAX_OTLP_HEADER_VALUE_BYTES
    ) {
      throw new Error('Invalid OTLP header');
    }
    cleanHeaders.push({ name: h.name, value: h.value });
  }
  const cleanAck = validateTelemetrySaveAck(ack);
  const body = cleanAck !== undefined
    ? { endpoint: input.endpoint, headers: cleanHeaders, ack: cleanAck }
    : { endpoint: input.endpoint, headers: cleanHeaders };
  const res = await satelliteHttpsRequest(fingerprint, 'POST', TELEMETRY_SAVE_OTLP_PATH, body);
  const parsed = parseRemoteTelemetryEnableResultShape(res);
  if (!parsed) throw new Error('Invalid telemetry save-otlp response');
  return parsed;
}

export async function requestAppTelemetryClearOtlp(fingerprint: string): Promise<RemoteTelemetryActionResult> {
  const res = await satelliteHttpsRequest(fingerprint, 'POST', TELEMETRY_CLEAR_OTLP_PATH, {});
  const parsed = parseRemoteTelemetryActionResultShape(res);
  if (!parsed) throw new Error('Invalid telemetry clear-otlp response');
  return parsed;
}

export async function requestAppTelemetryBackfillOffer(
  fingerprint: string,
  destination: TelemetryDestinationKind,
): Promise<BackfillOffer | null> {
  if (!isValidTelemetryDestinationKind(destination)) throw new Error('Invalid telemetry destination');
  const res = await satelliteHttpsRequest(fingerprint, 'GET', telemetryBackfillOfferPath(destination));
  if (!isPlainRecordValue(res)) throw new Error('Invalid telemetry backfill-offer response');
  const offer = parseBackfillOfferShape(res.offer);
  if (offer === undefined) throw new Error('Invalid telemetry backfill-offer response');
  return offer;
}

export async function requestAppTelemetryBackfillStatus(
  fingerprint: string,
  destination: TelemetryDestinationKind,
): Promise<BackfillStatus | null> {
  if (!isValidTelemetryDestinationKind(destination)) throw new Error('Invalid telemetry destination');
  const res = await satelliteHttpsRequest(fingerprint, 'GET', telemetryBackfillStatusPath(destination));
  if (!isPlainRecordValue(res)) throw new Error('Invalid telemetry backfill-status response');
  const status = parseBackfillStatusShape(res.status);
  if (status === undefined) throw new Error('Invalid telemetry backfill-status response');
  return status;
}

export async function requestAppTelemetryBackfillStart(
  fingerprint: string,
  destination: TelemetryDestinationKind,
  range: BackfillRange,
): Promise<RemoteBackfillStartResponse> {
  if (!isValidTelemetryDestinationKind(destination)) throw new Error('Invalid telemetry destination');
  if (!isValidBackfillRange(range)) throw new Error('Invalid backfill range');
  const res = await satelliteHttpsRequest(fingerprint, 'POST', telemetryBackfillStartPath(destination), { range });
  if (!isPlainRecordValue(res) || typeof res.ok !== 'boolean' || (res.reason !== undefined && typeof res.reason !== 'string')) {
    throw new Error('Invalid telemetry backfill-start response');
  }
  return res.ok ? { ok: true } : { ok: false, ...(typeof res.reason === 'string' ? { reason: res.reason } : {}) };
}

export async function requestAppTelemetryBackfillCancel(
  fingerprint: string,
  destination: TelemetryDestinationKind,
): Promise<void> {
  if (!isValidTelemetryDestinationKind(destination)) throw new Error('Invalid telemetry destination');
  const res = await satelliteHttpsRequest(fingerprint, 'POST', telemetryBackfillCancelPath(destination), {});
  if (!isPlainRecordValue(res) || res.ok !== true) throw new Error('Invalid telemetry backfill-cancel response');
}

export async function requestAppTelemetryBackfillDismiss(
  fingerprint: string,
  destination: TelemetryDestinationKind,
): Promise<void> {
  if (!isValidTelemetryDestinationKind(destination)) throw new Error('Invalid telemetry destination');
  const res = await satelliteHttpsRequest(fingerprint, 'POST', telemetryBackfillDismissPath(destination), {});
  if (!isPlainRecordValue(res) || res.ok !== true) throw new Error('Invalid telemetry backfill-dismiss response');
}

// Remote Annex settings and network-member parity (#4676)

function isValidAnnexSettingsShape(value: unknown): value is import('../../shared/types').AnnexSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  if (
    typeof s.enableServer !== 'boolean'
    || typeof s.enableClient !== 'boolean'
    || typeof s.deviceName !== 'string'
    || typeof s.alias !== 'string'
    || typeof s.icon !== 'string'
    || typeof s.color !== 'string'
    || typeof s.autoReconnect !== 'boolean'
  ) {
    return false;
  }
  if (s.loopbackOnly !== undefined && typeof s.loopbackOnly !== 'boolean') return false;
  if (s.reachableAs !== undefined && typeof s.reachableAs !== 'string') return false;
  if (s.networkEnabled !== undefined && typeof s.networkEnabled !== 'boolean') return false;
  if (s.acceptHandoffs !== undefined && typeof s.acceptHandoffs !== 'boolean') return false;
  if (s.statusDebug !== undefined && typeof s.statusDebug !== 'boolean') return false;
  return true;
}

function isValidAnnexNetworkMemberListing(value: unknown): value is import('../../shared/types').AnnexNetworkMemberListing {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const m = value as Record<string, unknown>;
  return (
    typeof m.fingerprint === 'string'
    && typeof m.name === 'string'
    && (m.kind === 'desktop' || m.kind === 'phone')
    && typeof m.connected === 'boolean'
    && typeof m.memberCount === 'number'
    && Number.isSafeInteger(m.memberCount)
    && m.memberCount >= 0
    && typeof m.lastHeard === 'string'
  );
}

export async function requestAnnexSettings(
  fingerprint: string,
): Promise<import('../../shared/types').AnnexSettings> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', '/api/v1/annex/settings');
  if (!res || typeof res !== 'object' || Array.isArray(res)) {
    throw new Error('Invalid Annex settings response');
  }
  const settings = (res as { settings?: unknown }).settings;
  if (!isValidAnnexSettingsShape(settings)) {
    throw new Error('Invalid Annex settings response');
  }
  return settings;
}

export async function requestAnnexNetworkMembers(
  fingerprint: string,
): Promise<import('../../shared/types').RemoteAnnexNetworkMembersResult> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', '/api/v1/annex/network-members');
  if (!res || typeof res !== 'object' || Array.isArray(res)) {
    throw new Error('Invalid Annex network members response');
  }
  const { members, truncated } = res as { members?: unknown; truncated?: unknown };
  if (
    !Array.isArray(members)
    || !members.every(isValidAnnexNetworkMemberListing)
    || (truncated !== undefined && typeof truncated !== 'boolean')
  ) {
    throw new Error('Invalid Annex network members response');
  }
  return { members, truncated: truncated === true };
}

export async function requestRenameAnnexDevice(
  satelliteId: string,
  deviceFingerprint: string,
  name: string,
): Promise<boolean> {
  if (!deviceFingerprint || deviceFingerprint.length > 256 || hasForbiddenAnnexDeviceNameChars(deviceFingerprint)) {
    throw new Error('Invalid device fingerprint');
  }
  if (!name || name.length > MAX_ANNEX_DEVICE_NAME_LENGTH || hasForbiddenAnnexDeviceNameChars(name)) {
    throw new Error('Invalid device name');
  }
  const res = await satelliteHttpsRequest(satelliteId, 'POST', '/api/v1/annex/devices/rename', {
    fingerprint: deviceFingerprint,
    name,
  });
  if (!res || typeof res !== 'object' || Array.isArray(res) || typeof (res as { renamed?: unknown }).renamed !== 'boolean') {
    throw new Error('Invalid Annex rename response');
  }
  return (res as { renamed: boolean }).renamed;
}

// Read-only managed-library parity (#4662)

export async function requestManagedLibraryParts(
  fingerprint: string,
  kind: ManagedPartKind,
  options?: { offset?: number; limit?: number },
): Promise<RemoteManagedPartsListResponse> {
  if (!isManagedPartKind(kind)) throw new Error('Invalid managed part kind');
  if (options?.offset !== undefined && (!Number.isSafeInteger(options.offset) || options.offset < 0)) throw new Error('Invalid offset');
  if (options?.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > MANAGED_PARTS_MAX_LIMIT)) throw new Error('Invalid limit');
  const route = options !== undefined ? managedPartsListPath(kind, options) : managedPartsListPath(kind);
  return await satelliteHttpsRequest(fingerprint, 'GET', route) as RemoteManagedPartsListResponse;
}

export async function requestManagedLibraryPart(fingerprint: string, partId: string): Promise<RemoteManagedPartResponse> {
  if (!isValidManagedPartId(partId)) throw new Error('Invalid managed partId');
  return await satelliteHttpsRequest(fingerprint, 'GET', managedPartPath(partId)) as RemoteManagedPartResponse;
}

export async function requestManagedLibraryPartConsumers(fingerprint: string, partId: string): Promise<RemoteManagedConsumersResponse> {
  if (!isValidManagedPartId(partId)) throw new Error('Invalid managed partId');
  return await satelliteHttpsRequest(fingerprint, 'GET', managedPartConsumersPath(partId)) as RemoteManagedConsumersResponse;
}

export async function requestManagedModelEfforts(fingerprint: string, cli: string): Promise<RemoteManagedModelEffortsResponse> {
  if (!isValidManagedCliId(cli)) throw new Error('Invalid cli');
  return await satelliteHttpsRequest(fingerprint, 'GET', managedModelEffortsPath(cli)) as RemoteManagedModelEffortsResponse;
}

export async function requestManagedProjectTemplates(fingerprint: string): Promise<RemoteManagedProjectTemplatesResponse> {
  return await satelliteHttpsRequest(fingerprint, 'GET', MANAGED_PROJECT_TEMPLATES_PATH) as RemoteManagedProjectTemplatesResponse;
}

export async function requestManagedProjectGitExcludes(fingerprint: string, projectId: string): Promise<RemoteManagedProjectGitExcludesResponse> {
  assertParityId(projectId, 'projectId');
  return await satelliteHttpsRequest(fingerprint, 'GET', managedProjectGitExcludesPath(projectId)) as RemoteManagedProjectGitExcludesResponse;
}

export async function requestManagedProjectParts(fingerprint: string, projectId: string): Promise<RemoteManagedProjectPartsResponse> {
  assertParityId(projectId, 'projectId');
  return await satelliteHttpsRequest(fingerprint, 'GET', managedProjectPartsPath(projectId)) as RemoteManagedProjectPartsResponse;
}

export async function requestManagedPreviewDraft(
  fingerprint: string,
  projectId: string,
  input: RemoteManagedDraftPreviewInput,
): Promise<RemoteManagedPreviewResponse> {
  assertParityId(projectId, 'projectId');
  return await satelliteHttpsRequest(fingerprint, 'POST', managedPreviewDraftPath(projectId), input as unknown as Record<string, unknown>) as RemoteManagedPreviewResponse;
}

export async function requestManagedPreview(
  fingerprint: string,
  projectId: string,
  agentId: string,
  setup?: RemoteManagedSetupInput,
): Promise<RemoteManagedPreviewResponse> {
  assertParityId(projectId, 'projectId');
  assertParityId(agentId, 'agentId');
  const body = setup !== undefined ? { setup } : {};
  return await satelliteHttpsRequest(fingerprint, 'POST', managedPreviewPath(projectId, agentId), body) as RemoteManagedPreviewResponse;
}

export async function requestManagedPreviewUnmanage(fingerprint: string, projectId: string, agentId: string): Promise<RemoteManagedPlainPreviewResponse> {
  assertParityId(projectId, 'projectId');
  assertParityId(agentId, 'agentId');
  return await satelliteHttpsRequest(fingerprint, 'GET', managedPreviewUnmanagePath(projectId, agentId)) as RemoteManagedPlainPreviewResponse;
}

export async function requestManagedPreviewConvert(fingerprint: string, projectId: string, agentId: string): Promise<RemoteManagedConvertPreviewResponse> {
  assertParityId(projectId, 'projectId');
  assertParityId(agentId, 'agentId');
  return await satelliteHttpsRequest(fingerprint, 'GET', managedPreviewConvertPath(projectId, agentId)) as RemoteManagedConvertPreviewResponse;
}

export async function requestManagedPersonaCopies(fingerprint: string, projectId: string, agentId: string): Promise<RemoteManagedPersonaCopiesResponse> {
  assertParityId(projectId, 'projectId');
  assertParityId(agentId, 'agentId');
  return await satelliteHttpsRequest(fingerprint, 'GET', managedPersonaCopiesPath(projectId, agentId)) as RemoteManagedPersonaCopiesResponse;
}

// Managed-library and template write parity (#4662)

const managedWritesTransport: ManagedWritesTransport = (fingerprint, method, urlPath, body, options) =>
  requestSatelliteRaw(fingerprint, {
    method,
    path: urlPath,
    timeoutMs: 30_000,
    maxResponseBytes: options?.maxResponseBytes ?? MANAGED_WRITES_LIMITS.maxResponseBytes,
    ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });

export function requestCreateManagedPart(
  fingerprint: string,
  input: RemoteCreateManagedPartInput,
): Promise<RemoteManagedPartSummary> {
  return createRemoteManagedPart(managedWritesTransport, fingerprint, input);
}

export function requestUpdateManagedPart(
  fingerprint: string,
  partId: string,
  input: RemoteUpdateManagedPartInput,
): Promise<RemoteManagedPartSummary> {
  return updateRemoteManagedPart(managedWritesTransport, fingerprint, partId, input);
}

export function requestForkManagedPart(
  fingerprint: string,
  partId: string,
  input?: RemoteForkManagedPartInput,
): Promise<RemoteManagedPartSummary> {
  return input !== undefined
    ? forkRemoteManagedPart(managedWritesTransport, fingerprint, partId, input)
    : forkRemoteManagedPart(managedWritesTransport, fingerprint, partId);
}

export function requestDeleteManagedPart(
  fingerprint: string,
  partId: string,
  input: RemoteDeleteManagedPartInput,
): Promise<void> {
  return deleteRemoteManagedPart(managedWritesTransport, fingerprint, partId, input);
}

export function requestRestoreManagedPartRevision(
  fingerprint: string,
  partId: string,
  input: RemoteRestorePartRevisionInput,
): Promise<RemoteManagedPartSummary> {
  return restoreRemotePartRevision(managedWritesTransport, fingerprint, partId, input);
}

export function requestDeleteManagedTemplate(
  fingerprint: string,
  templateId: string,
): Promise<void> {
  return deleteRemoteManagedTemplate(managedWritesTransport, fingerprint, templateId);
}

export function requestCreateTemplateFromAgent(
  fingerprint: string,
  projectId: string,
  agentId: string,
  input: RemoteTemplateFromAgentInput,
): Promise<ManagedTemplate> {
  return createRemoteTemplateFromAgent(managedWritesTransport, fingerprint, projectId, agentId, input);
}

export function requestCreateManagedAgent(
  fingerprint: string,
  projectId: string,
  input: RemoteCreateManagedAgentInput,
): Promise<RemoteCreatedManagedAgent> {
  return createRemoteManagedAgent(managedWritesTransport, fingerprint, projectId, input);
}

export function requestConvertAgentToManaged(
  fingerprint: string,
  projectId: string,
  agentId: string,
  input: RemoteConvertManagedAgentInput,
): Promise<ManagedAgentSetup> {
  return convertRemoteAgentToManaged(managedWritesTransport, fingerprint, projectId, agentId, input);
}

export function requestUnmanageAgent(
  fingerprint: string,
  projectId: string,
  agentId: string,
  input: RemoteUnmanageAgentInput,
): Promise<void> {
  return unmanageRemoteAgent(managedWritesTransport, fingerprint, projectId, agentId, input);
}

export function requestApplyManagedSettings(
  fingerprint: string,
  projectId: string,
  agentId: string,
  input: RemoteApplyManagedSettingsInput,
): Promise<void> {
  return applyRemoteManagedSettings(managedWritesTransport, fingerprint, projectId, agentId, input);
}

export function requestSetClubhouseFeatures(
  fingerprint: string,
  projectId: string,
  agentId: string,
  input: RemoteSetClubhouseFeaturesInput,
): Promise<boolean> {
  return setRemoteClubhouseFeatures(managedWritesTransport, fingerprint, projectId, agentId, input);
}

export function requestRemovePersonaCopies(
  fingerprint: string,
  projectId: string,
  agentId: string,
  input: RemoteRemovePersonaCopiesInput,
): Promise<ManagedPersonaCopiesRemoval> {
  return removeRemotePersonaCopies(managedWritesTransport, fingerprint, projectId, agentId, input);
}

export function requestReviewProjectPart(
  fingerprint: string,
  projectId: string,
  input: RemoteReviewProjectPartInput,
): Promise<ProjectPartReview> {
  return reviewRemoteProjectPart(managedWritesTransport, fingerprint, projectId, input);
}

export function requestAddProjectPart(
  fingerprint: string,
  projectId: string,
  input: RemoteAddProjectPartInput,
): Promise<RemoteManagedPartSummary> {
  return addRemoteProjectPart(managedWritesTransport, fingerprint, projectId, input);
}

export function requestUpdateProjectPart(
  fingerprint: string,
  projectId: string,
  partId: string,
  input: RemoteUpdateProjectPartInput,
): Promise<RemoteManagedPartSummary> {
  return updateRemoteProjectPart(managedWritesTransport, fingerprint, projectId, partId, input);
}

export function requestKeepProjectPart(
  fingerprint: string,
  projectId: string,
  partId: string,
  input: RemoteKeepProjectPartInput,
): Promise<void> {
  return keepRemoteProjectPart(managedWritesTransport, fingerprint, projectId, partId, input);
}

export function requestReviewProjectTemplate(
  fingerprint: string,
  projectId: string,
  input: RemoteReviewProjectTemplateInput,
): Promise<RemoteProjectTemplateReview> {
  return reviewRemoteProjectTemplate(managedWritesTransport, fingerprint, projectId, input);
}

export function requestAddProjectTemplate(
  fingerprint: string,
  projectId: string,
  input: RemoteAddProjectTemplateInput,
): Promise<ManagedTemplate> {
  return addRemoteProjectTemplate(managedWritesTransport, fingerprint, projectId, input);
}

export function requestUpdateProjectTemplate(
  fingerprint: string,
  projectId: string,
  templateId: string,
  input: RemoteUpdateProjectTemplateInput,
): Promise<RemoteUpdateProjectTemplateResponse> {
  return updateRemoteProjectTemplate(managedWritesTransport, fingerprint, projectId, templateId, input);
}

export function requestKeepProjectTemplate(
  fingerprint: string,
  projectId: string,
  templateId: string,
  input: RemoteKeepProjectTemplateInput,
): Promise<void> {
  return keepRemoteProjectTemplate(managedWritesTransport, fingerprint, projectId, templateId, input);
}

// Group-project remote parity (#4677)

export async function requestGroupParityList(
  fingerprint: string,
  options?: { offset?: number; limit?: number },
): Promise<RemoteGroupListResponse> {
  if (options?.offset !== undefined && (!Number.isSafeInteger(options.offset) || options.offset < 0)) throw new Error('Invalid offset');
  if (options?.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > GROUP_PARITY_MAX_LIST_LIMIT)) throw new Error('Invalid limit');
  const route = options !== undefined ? groupParityListPath(options) : groupParityListPath();
  return await satelliteHttpsRequest(fingerprint, 'GET', route) as RemoteGroupListResponse;
}

export async function requestGroupParityHostView(fingerprint: string, groupProjectId: string): Promise<RemoteGroupHostViewResponse> {
  if (!isValidGroupParityId(groupProjectId)) throw new Error('Invalid groupProjectId');
  return await satelliteHttpsRequest(fingerprint, 'GET', groupParityHostViewPath(groupProjectId)) as RemoteGroupHostViewResponse;
}

export async function requestGroupParityScopeOptions(fingerprint: string): Promise<RemoteGroupScopeOptionsResponse> {
  return await satelliteHttpsRequest(fingerprint, 'GET', GROUP_PARITY_SCOPE_OPTIONS_PATH) as RemoteGroupScopeOptionsResponse;
}

export async function requestGroupParityOperations(fingerprint: string, groupProjectId: string): Promise<RemoteGroupOperationsResponse> {
  if (!isValidGroupParityId(groupProjectId)) throw new Error('Invalid groupProjectId');
  return await satelliteHttpsRequest(fingerprint, 'GET', groupParityOperationsPath(groupProjectId)) as RemoteGroupOperationsResponse;
}

export async function requestGroupParityRetentionConfig(fingerprint: string, groupProjectId: string): Promise<RemoteGroupRetentionConfigResponse> {
  if (!isValidGroupParityId(groupProjectId)) throw new Error('Invalid groupProjectId');
  return await satelliteHttpsRequest(fingerprint, 'GET', groupParityRetentionPath(groupProjectId)) as RemoteGroupRetentionConfigResponse;
}

export async function requestGroupParityEstimateTrim(
  fingerprint: string,
  groupProjectId: string,
  maxPerTopic: number,
  maxTotal: number,
): Promise<RemoteGroupEstimateTrimResponse> {
  if (!isValidGroupParityId(groupProjectId)) throw new Error('Invalid groupProjectId');
  if (!Number.isSafeInteger(maxPerTopic) || maxPerTopic < 1 || !Number.isSafeInteger(maxTotal) || maxTotal < 1) throw new Error('Invalid retention limits');
  return await satelliteHttpsRequest(fingerprint, 'GET', groupParityEstimateTrimPath(groupProjectId, maxPerTopic, maxTotal)) as RemoteGroupEstimateTrimResponse;
}

export async function requestGroupParityMembers(fingerprint: string, groupProjectId: string): Promise<RemoteGroupMembersResponse> {
  if (!isValidGroupParityId(groupProjectId)) throw new Error('Invalid groupProjectId');
  return await satelliteHttpsRequest(fingerprint, 'GET', groupParityMembersPath(groupProjectId)) as RemoteGroupMembersResponse;
}

export async function requestGroupParityPreviewAutoJoin(
  fingerprint: string,
  scope: GroupProjectScope,
  options?: GroupProjectMembershipOptions,
): Promise<RemoteGroupPreviewAutoJoinResponse> {
  if (!isValidGroupScopeInput(scope)) throw new Error('Invalid scope');
  if (options !== undefined && !isValidGroupMembershipOptionsInput(options)) throw new Error('Invalid options');
  const body = options !== undefined ? { scope, options } : { scope };
  return await satelliteHttpsRequest(fingerprint, 'POST', GROUP_PARITY_PREVIEW_AUTO_JOIN_PATH, body as unknown as Record<string, unknown>) as RemoteGroupPreviewAutoJoinResponse;
}

export async function requestGroupParityCoverage(
  fingerprint: string,
  options?: { groupProjectId?: string; offset?: number; limit?: number },
): Promise<RemoteGroupCoverageResponse> {
  if (options?.groupProjectId !== undefined && !isValidGroupParityId(options.groupProjectId)) throw new Error('Invalid groupProjectId');
  if (options?.offset !== undefined && (!Number.isSafeInteger(options.offset) || options.offset < 0)) throw new Error('Invalid offset');
  if (options?.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > GROUP_PARITY_MAX_LIST_LIMIT)) throw new Error('Invalid limit');
  const route = options !== undefined ? groupParityCoveragePath(options) : groupParityCoveragePath();
  return await satelliteHttpsRequest(fingerprint, 'GET', route) as RemoteGroupCoverageResponse;
}

export async function requestGroupParityRoster(fingerprint: string, groupProjectId: string): Promise<RemoteGroupRosterResponse> {
  if (!isValidGroupParityId(groupProjectId)) throw new Error('Invalid groupProjectId');
  return await satelliteHttpsRequest(fingerprint, 'GET', groupParityRosterPath(groupProjectId)) as RemoteGroupRosterResponse;
}

export async function requestGroupParityDismissRefusals(fingerprint: string, groupProjectId: string): Promise<RemoteGroupDismissRefusalsResponse> {
  if (!isValidGroupParityId(groupProjectId)) throw new Error('Invalid groupProjectId');
  return await satelliteHttpsRequest(fingerprint, 'POST', groupParityDismissRefusalsPath(groupProjectId), {}) as RemoteGroupDismissRefusalsResponse;
}

export async function requestGroupParitySaveRetentionConfig(
  fingerprint: string,
  groupProjectId: string,
  maxPerTopic: number,
  maxTotal: number,
): Promise<RemoteGroupSaveRetentionResponse> {
  if (!isValidGroupParityId(groupProjectId)) throw new Error('Invalid groupProjectId');
  if (!Number.isSafeInteger(maxPerTopic) || maxPerTopic < 1 || !Number.isSafeInteger(maxTotal) || maxTotal < 1) throw new Error('Invalid retention limits');
  return await satelliteHttpsRequest(fingerprint, 'POST', groupParityRetentionPath(groupProjectId), { maxPerTopic, maxTotal }) as RemoteGroupSaveRetentionResponse;
}

export async function requestGroupParityInjectMessage(
  fingerprint: string,
  agentId: string,
  message: string,
): Promise<RemoteGroupInjectMessageResponse> {
  if (!isValidGroupParityId(agentId)) throw new Error('Invalid agentId');
  if (typeof message !== 'string' || message.length === 0 || Buffer.byteLength(message, 'utf8') > GROUP_PARITY_MAX_MESSAGE_BYTES) throw new Error('Invalid message');
  return await satelliteHttpsRequest(fingerprint, 'POST', GROUP_PARITY_INJECT_MESSAGE_PATH, { agentId, message }) as RemoteGroupInjectMessageResponse;
}

export async function requestGroupParityAnswerAutoJoinOffer(
  fingerprint: string,
  groupProjectId: string,
  accept: boolean,
): Promise<RemoteGroupAnswerAutoJoinOfferResponse> {
  if (!isValidGroupParityId(groupProjectId)) throw new Error('Invalid groupProjectId');
  if (typeof accept !== 'boolean') throw new Error('Invalid accept');
  return await satelliteHttpsRequest(fingerprint, 'POST', groupParityAutoJoinOfferPath(groupProjectId), { accept }) as RemoteGroupAnswerAutoJoinOfferResponse;
}

export async function requestGroupParitySetOwnGrant(
  fingerprint: string,
  groupProjectId: string,
  grant: GroupParityOwnGrant,
  mode: GroupParityOwnGrantMode,
): Promise<RemoteGroupSetOwnGrantResponse> {
  if (!isValidGroupParityId(groupProjectId)) throw new Error('Invalid groupProjectId');
  if (!isGroupParityOwnGrant(grant)) throw new Error('Invalid grant');
  if (!isGroupParityOwnGrantMode(mode)) throw new Error('Invalid mode');
  return await satelliteHttpsRequest(fingerprint, 'POST', groupParityOwnGrantsPath(groupProjectId), { grant, mode }) as RemoteGroupSetOwnGrantResponse;
}

export async function requestGroupParityAddMember(
  fingerprint: string,
  groupProjectId: string,
  agentId: string,
): Promise<RemoteGroupMembersResponse> {
  if (!isValidGroupParityId(groupProjectId)) throw new Error('Invalid groupProjectId');
  if (!isValidGroupMemberAddress(agentId)) throw new Error('Invalid agentId');
  const res = await satelliteHttpsRequest(fingerprint, 'POST', groupParityAddMemberPath(groupProjectId), { agentId });
  if (!isRemoteGroupMembersResponse(res)) throw new Error('Invalid group-project add-member response');
  return res;
}

export async function requestGroupParityExcludeMember(
  fingerprint: string,
  groupProjectId: string,
  agentId: string,
): Promise<RemoteGroupMembersResponse> {
  if (!isValidGroupParityId(groupProjectId)) throw new Error('Invalid groupProjectId');
  if (!isValidGroupMemberAddress(agentId)) throw new Error('Invalid agentId');
  const res = await satelliteHttpsRequest(fingerprint, 'POST', groupParityExcludeMemberPath(groupProjectId), { agentId });
  if (!isRemoteGroupMembersResponse(res)) throw new Error('Invalid group-project exclude-member response');
  return res;
}

export async function requestGroupParityConfirmUnlinkedMembers(
  fingerprint: string,
  groupProjectId: string,
  confirmLeaving: string[],
): Promise<RemoteGroupMembersResponse> {
  if (!isValidGroupParityId(groupProjectId)) throw new Error('Invalid groupProjectId');
  if (!isValidGroupConfirmLeavingInput(confirmLeaving)) throw new Error('Invalid confirmLeaving');
  const res = await satelliteHttpsRequest(fingerprint, 'POST', groupParityConfirmUnlinkedMembersPath(groupProjectId), { confirmLeaving });
  if (!isRemoteGroupMembersResponse(res)) throw new Error('Invalid group-project confirm-unlinked-members response');
  return res;
}

export async function requestGroupParitySetAutomaticMembership(
  fingerprint: string,
  groupProjectId: string,
  options: { autoJoin: boolean; includeLinkedComputers: boolean },
): Promise<RemoteGroupMembersResponse> {
  if (!isValidGroupParityId(groupProjectId)) throw new Error('Invalid groupProjectId');
  if (!isValidGroupAutomaticMembershipInput(options)) throw new Error('Invalid automatic membership options');
  const res = await satelliteHttpsRequest(
    fingerprint,
    'POST',
    groupParityAutomaticMembershipPath(groupProjectId),
    { autoJoin: options.autoJoin, includeLinkedComputers: options.includeLinkedComputers },
  );
  if (!isRemoteGroupMembersResponse(res)) throw new Error('Invalid group-project automatic-membership response');
  return res;
}

export async function requestGroupParityCreateHosts(fingerprint: string): Promise<RemoteGroupCreateHostsResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', GROUP_PARITY_CREATE_HOSTS_PATH);
  if (!isRemoteGroupCreateHostsResponse(res)) throw new Error('Invalid group-project create-hosts response');
  return res;
}

export async function requestGroupParityCreateOnHost(
  fingerprint: string,
  host: string,
  name: string,
  options?: GroupProjectCreateOptions,
  retryOf?: string,
): Promise<RemoteGroupCreateOnHostResponse> {
  if (!isValidGroupCreateHostTarget(host)) throw new Error('Invalid host');
  if (!isValidGroupCreateName(name)) throw new Error('Invalid group project name');
  if (options !== undefined && !isValidGroupCreateOptionsInput(options)) throw new Error('Invalid create options');
  if (retryOf !== undefined && !isValidGroupCreateRequestId(retryOf)) throw new Error('Invalid retryOf');
  if (retryOf === undefined && (!options?.scope || options.scope.reach !== 'network')) throw new Error('Invalid network scope');
  const body: Record<string, unknown> = {
    host,
    name,
    ...(options !== undefined ? { options } : {}),
    ...(retryOf !== undefined ? { retryOf } : {}),
  };
  const res = await satelliteHttpsRequest(fingerprint, 'POST', GROUP_PARITY_CREATE_ON_HOST_PATH, body);
  if (!isRemoteGroupCreateOnHostResponse(res)) throw new Error('Invalid group-project create-on-host response');
  return res;
}

// Goobers instance remote parity (#4685)

export async function requestGoobersState(fingerprint: string): Promise<RemoteGoobersStateResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'GET', GOOBERS_PARITY_STATE_PATH);
  if (!isRemoteGoobersStateResponse(res)) throw new Error('Invalid Goobers state response');
  return res;
}

export async function requestGoobersValidateRoot(
  fingerprint: string,
  rootPath: string,
): Promise<RemoteGoobersValidateRootResponse> {
  if (!isValidGoobersRootPathInput(rootPath)) throw new Error('Invalid Goobers root path');
  const res = await satelliteHttpsRequest(fingerprint, 'POST', GOOBERS_PARITY_VALIDATE_ROOT_PATH, { path: rootPath });
  if (!isRemoteGoobersValidateRootResponse(res)) throw new Error('Invalid Goobers root validation response');
  return res;
}

export async function requestGoobersListRuns(
  fingerprint: string,
  query?: RunListQuery,
): Promise<RemoteGoobersListRunsResponse> {
  if (query !== undefined && !isValidGoobersRunListQuery(query)) throw new Error('Invalid Goobers run list query');
  const route = query !== undefined ? goobersParityRunsPath(query) : goobersParityRunsPath();
  const res = await satelliteHttpsRequest(fingerprint, 'GET', route);
  if (!isRemoteGoobersListRunsResponse(res)) throw new Error('Invalid Goobers run list response');
  return res;
}

export async function requestGoobersConnect(fingerprint: string): Promise<RemoteGoobersConnectResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'POST', GOOBERS_PARITY_CONNECT_PATH, {});
  if (!isRemoteGoobersStateResponse(res)) throw new Error('Invalid Goobers connect response');
  return res;
}

export async function requestGoobersDisconnect(fingerprint: string): Promise<RemoteGoobersDisconnectResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'POST', GOOBERS_PARITY_DISCONNECT_PATH, {});
  if (!isRemoteGoobersDisconnectResponse(res)) throw new Error('Invalid Goobers disconnect response');
  return res;
}

export async function requestGoobersDaemonStart(fingerprint: string): Promise<RemoteGoobersDaemonStartResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'POST', GOOBERS_PARITY_DAEMON_START_PATH, {});
  if (!isRemoteGoobersDaemonStartResponse(res)) throw new Error('Invalid Goobers daemon start response');
  return res;
}

export async function requestGoobersDaemonStop(fingerprint: string): Promise<RemoteGoobersDaemonStopResponse> {
  const res = await satelliteHttpsRequest(fingerprint, 'POST', GOOBERS_PARITY_DAEMON_STOP_PATH, {});
  if (!isRemoteGoobersDaemonStopResponse(res)) throw new Error('Invalid Goobers daemon stop response');
  return res;
}

export interface PairResultForUi { success: boolean; error?: string; alias?: string; fingerprint?: string }

/** Certificates read from discovered services, waiting for the person to compare and enter a PIN. */
const probedCertificates = new Map<string, annexTls.PinnedCertificate & { host: string; port: number }>();

/**
 * Reads the certificate a discovered service shows, so the person can compare
 * its code with the one in that computer's Annex settings before sending a PIN.
 */
export async function probeService(fingerprint: string): Promise<{ success: boolean; certFingerprint?: string; error?: string }> {
  // A discovered service, or a satellite that needs pairing again at its last announced address.
  const discovered = discoveredServices.get(fingerprint);
  const known = satellites.get(fingerprint);
  const host = discovered?.host || known?.host;
  const port = discovered?.mainPort || known?.mainPort;
  if (!discovered && !known) return { success: false, error: 'Service not found. It may have gone offline.' };
  if (!host || !port) return { success: false, error: "That computer hasn't been found on the network yet. Paste its pairing link instead." };
  try {
    const cert = await annexTls.probePeerCertificate(host, port);
    probedCertificates.set(fingerprint, { ...cert, host, port });
    return { success: true, certFingerprint: cert.fingerprint };
  } catch (err) { // telemetry-exempt: shown to the person pairing
    return { success: false, error: pairingReachError(err, discovered?.alias || known?.alias || '', host) };
  }
}

/**
 * Pair with a discovered service, after `probeService` and the person confirming
 * the certificate code matches. The PIN only ever goes to that certificate.
 */
export function pairWithService(fingerprint: string, pin: string): Promise<PairResultForUi> {
  return pairFlow(() => pairWithServiceImpl(fingerprint, pin), (r) => (r.success ? 'ok' : pairResultFor(r.error)));
}

async function pairWithServiceImpl(fingerprint: string, pin: string): Promise<PairResultForUi> {
  const probed = probedCertificates.get(fingerprint);
  if (!probed) return { success: false, error: "Check the computer's certificate code first." };
  const pairingPort = discoveredServices.get(fingerprint)?.pairingPort ?? satellites.get(fingerprint)?.pairingPort ?? 0;
  return pairOverTls({
    host: probed.host,
    port: probed.port,
    pinned: { certPem: probed.certPem, fingerprint: probed.fingerprint },
    expectedFingerprint: fingerprint,
    pairingPort,
    pin,
    alias: discoveredServices.get(fingerprint)?.alias ?? satellites.get(fingerprint)?.alias,
  });
}

/**
 * Pair using another computer's pairing link (the one its Annex settings show
 * as a QR code). The link names the certificate, so nothing needs comparing by
 * eye: an address showing any other certificate is never sent the PIN.
 */
export function pairWithLink(link: string, addressOverride?: string): Promise<PairResultForUi> {
  return pairFlow(() => pairWithLinkImpl(link, addressOverride), (r) => (r.success ? 'ok' : pairResultFor(r.error)));
}

async function pairWithLinkImpl(link: string, addressOverride?: string): Promise<PairResultForUi> {
  const parts = parsePairingUrl(link);
  if (!parts) return { success: false, error: "That isn't a Clubhouse pairing link. Copy it from the other computer's Annex settings." };
  const override = addressOverride?.trim() ? parseTypedHost(addressOverride) : undefined;
  if (override === null) return { success: false, error: 'Enter a host name or IP address, optionally followed by a TLS port, such as 127.0.0.1:7443.' };
  const hosts = override ? [override.host] : parts.hosts;
  const port = override?.port ?? parts.port;
  return pairWithExpectedCertificate({
    hosts, port, certFingerprint: parts.certFingerprint, pin: parts.pin, alias: parts.name,
    expectedFingerprint: parts.fingerprint, linkHosts: parts.hosts, linkPort: parts.port,
    mismatchError: 'The computer at that address is not the one in the link.',
  });
}

/** Pair without a link, trusting only the certificate fingerprint supplied out of band. */
export function pairWithEndpoint(address: string, pin: string, certificateFingerprint: string): Promise<PairResultForUi> {
  return pairFlow(async () => {
    const endpoint = parseTypedHost(address);
    if (!endpoint?.port) return { success: false, error: 'Enter a host name or IP address and its main TLS port, such as 127.0.0.1:7443.' };
    const certFingerprint = normalizeCertFingerprint(certificateFingerprint);
    if (!certFingerprint) return { success: false, error: "Enter the full certificate fingerprint from the other computer's Pairing link section, not its short certificate code." };
    if (!/^\d{6}$/.test(pin)) return { success: false, error: 'Enter the six-digit one-time code shown on the other computer.' };
    return pairWithExpectedCertificate({
      hosts: [endpoint.host], port: endpoint.port, certFingerprint, pin,
      mismatchError: "The certificate at that address doesn't match the fingerprint you entered. The one-time code was not sent. Check the fingerprint and address.",
    });
  }, (r) => (r.success ? 'ok' : pairResultFor(r.error)));
}

async function pairWithExpectedCertificate(target: {
  hosts: string[];
  port: number;
  certFingerprint: string;
  pin: string;
  alias?: string;
  expectedFingerprint?: string;
  linkHosts?: string[];
  linkPort?: number;
  mismatchError: string;
}): Promise<PairResultForUi> {
  let lastError = 'Could not reach that computer at any of its addresses.';
  for (const host of target.hosts) {
    let cert: annexTls.PinnedCertificate;
    try {
      cert = await annexTls.probePeerCertificate(host, target.port);
    } catch (err) { // telemetry-exempt: the next address is tried, and the last error is shown
      lastError = pairingReachError(err, target.alias ?? '', host);
      continue;
    }
    if (!annexTls.sameCertificateFingerprint(cert.fingerprint, target.certFingerprint)) {
      appLog('core:annex-client', 'warn', 'Pairing address showed a different certificate; not sending the PIN', { meta: { host, port: target.port } });
      lastError = target.mismatchError;
      continue;
    }
    return pairOverTls({ ...target, host, pinned: cert, pairingPort: 0 });
  }
  return { success: false, error: lastError };
}

/** A failure to reach a computer while pairing, as what happened and what to do. */
function pairingReachError(err: unknown, alias: string, host: string): string {
  return annexProblemText(describeAnnexProblem(classifyConnectionError(err), alias, { pairing: true, host }));
}

/** Plain messages for a satellite's pairing refusals that don't carry their own. */
function pairErrorMessage(status: number, body: { error?: string; message?: string }): string {
  if (typeof body.message === 'string' && body.message) return body.message;
  if (status === 404) return 'That computer needs a newer version of Clubhouse to pair. Update it, then pair again.';
  if (body.error === 'invalid_pin') return "That code doesn't match. Check the code on the other computer and try again.";
  if (body.error === 'rate_limited') return 'Too many attempts. Wait a moment and try again.';
  return body.error || `Pairing failed (HTTP ${status})`;
}

async function pairOverTls(target: {
  host: string;
  port: number;
  pinned: annexTls.PinnedCertificate;
  expectedFingerprint?: string;
  pairingPort: number;
  pin: string;
  /** The name it's known by so far, for messages. */
  alias?: string;
  /** Every host its pairing link lists, remembered as other ways to reach it (#3058). */
  linkHosts?: string[];
  linkPort?: number;
}): Promise<PairResultForUi> {
  const localIdentity = annexIdentity.getOrCreateIdentity();
  if (target.expectedFingerprint?.toLowerCase() === localIdentity.fingerprint.toLowerCase()) {
    return { success: false, error: "That's this computer." };
  }
  const localSettings = annexSettings.getSettings();
  let res: { status: number; body: string };
  try {
    const tlsOptions = annexTls.createPinnedTlsClientOptions(localIdentity, target.pinned);
    res = await pinnedJsonPost(target.host, target.port, '/pair', tlsOptions, {
      pin: target.pin,
      publicKey: localIdentity.publicKey,
      alias: localSettings.alias,
      icon: localSettings.icon,
      color: localSettings.color,
      certBinding: annexTls.signCertBinding(localIdentity),
      // Ask to join as an Annex Network member (#3061); a satellite with it on agrees.
      ...(annexSettings.networkEnabled(localSettings) && { network: 1 }),
      // This machine's pairing into its network, if it has one, so it keeps it (#3107).
      ...(annexSettings.networkEnabled(localSettings) && membership.ownPairing() && { selfPairing: membership.ownPairing() }),
    });
  } catch (err) { // telemetry-exempt: shown to the person pairing; the pair flow records the result
    return { success: false, error: pairingReachError(err, target.alias ?? '', target.host) };
  }

  let body: Record<string, unknown> = {};
  try { body = JSON.parse(res.body) as Record<string, unknown>; } catch { /* telemetry-exempt: the status still says what happened */ }
  if (res.status !== 200) {
    return { success: false, error: pairErrorMessage(res.status, body as { error?: string; message?: string }) };
  }

  // Believe nothing in the answer that doesn't check out against what we pinned.
  const fingerprint = typeof body.fingerprint === 'string' ? body.fingerprint.toLowerCase() : '';
  const publicKey = typeof body.publicKey === 'string' ? body.publicKey : '';
  if (!fingerprint || !publicKey || annexIdentity.computeFingerprint(publicKey) !== fingerprint
    || (target.expectedFingerprint && fingerprint !== target.expectedFingerprint.toLowerCase())) {
    return { success: false, error: "That computer's answer didn't match its identity. Nothing was saved." };
  }
  if (fingerprint === localIdentity.fingerprint.toLowerCase()) return { success: false, error: "That's this computer." };
  if (typeof body.tlsCertificateFingerprint === 'string'
    && !annexTls.sameCertificateFingerprint(body.tlsCertificateFingerprint, target.pinned.fingerprint)) {
    return { success: false, error: "That computer's answer didn't match its certificate. Nothing was saved." };
  }

  const alias = typeof body.alias === 'string' && body.alias ? body.alias : 'Clubhouse';
  const icon = typeof body.icon === 'string' && body.icon ? body.icon : 'computer';
  const color = typeof body.color === 'string' && body.color ? body.color : 'indigo';
  // As a member: the server's pairing into the network, never a stamp of this machine's own (#3107).
  const joined = body.network === 1 && annexSettings.networkEnabled(localSettings);
  const serverPairing = joined ? membership.readPairing(body.serverPairing) : undefined;
  const myPairing = joined ? membership.readPairing(body.pairing) : undefined;
  // The address used, when it isn't one the link lists (an override, or pairing without a link),
  // is this machine's own route there: never shared with other members (#3608).
  const ownRoute = !(target.linkHosts ?? []).some((host) => host.toLowerCase() === target.host.toLowerCase());
  const stored = annexPeers.getPeer(fingerprint);
  // Saved routes carry over only to the same identity with the same pinned certificate: nothing in a
  // pairing answer proves a new certificate belongs to it, so a changed one holds them back instead.
  const certContinuity = !!stored?.tlsCertificateFingerprint
    && annexTls.sameCertificateFingerprint(stored.tlsCertificateFingerprint, target.pinned.fingerprint);
  annexPeers.addPeer(freshSavedPairing(annexPeers.withSavedRoutes(stored, {
    fingerprint,
    publicKey,
    alias,
    icon,
    color,
    pairedAt: serverPairing?.joinedAt ?? new Date().toISOString(),
    ...(serverPairing && { pairingId: serverPairing.id }),
    lastSeen: new Date().toISOString(),
    // We paired with them, so they're our satellite; as network members each controls the other.
    role: body.network === 1 && annexSettings.networkEnabled(localSettings) ? 'member' : 'satellite',
    ...(body.network === 1 && annexSettings.networkEnabled(localSettings) && { kind: 'desktop' as const, addedBy: localIdentity.fingerprint }),
    tlsCertificateFingerprint: target.pinned.fingerprint,
    tlsCertificatePem: target.pinned.certPem,
    knownHosts: rememberHost(target.linkHosts, target.host),
    hostPorts: {
      ...Object.fromEntries((target.linkHosts ?? []).map((host) => [host.toLowerCase(), target.linkPort ?? target.port])),
      [target.host.toLowerCase()]: target.port,
    },
    // An address of this machine's own never becomes the default port when the old one can stand.
    mainPort: target.linkPort ?? (ownRoute && certContinuity && stored?.mainPort ? stored.mainPort : target.port),
    ...(ownRoute && { privateHosts: [target.host.toLowerCase()] }),
    // The link's own endpoints came from the device itself: shared at the link's port, even if a host was also typed here.
    ...((target.linkHosts ?? []).some((host) => !isAnnexLoopback(host)) && {
      sharedEndpoints: Object.fromEntries((target.linkHosts ?? []).filter((host) => !isAnnexLoopback(host))
        .map((host) => [host.toLowerCase(), target.linkPort ?? target.port])),
    }),
  }, certContinuity)));

  probedCertificates.delete(fingerprint);
  // A new pairing starts new read lifetimes on this side too (#4129); earlier pending reads end.
  notePairingRenewed(fingerprint);
  if (myPairing) membership.adoptOwnPairing(myPairing);
  if (body.network === 1 && annexSettings.networkEnabled(localSettings)) membership.noteLocalJoin(fingerprint);
  if (discoveredServices.delete(fingerprint)) broadcastDiscoveredChanged();
  const previous = satellites.get(fingerprint);
  if (previous) disconnectSatellite(previous);
  // Paired again (perhaps with a new certificate): nothing from the old pairing carries over.
  networkChannel.closeFor(fingerprint);
  annexControl.closeFor(fingerprint, 'both', true);

  const sat: SatelliteConnectionInternal = {
    id: fingerprint,
    alias,
    icon,
    color,
    fingerprint,
    state: 'disconnected',
    host: target.host,
    mainPort: target.port,
    pairingPort: target.pairingPort,
    snapshot: null,
    lastError: null,
    ws: null,
    reconnectTimer: null,
    reconnectAttempt: 0,
    needsPairing: false,
    heartbeatInterval: null,
    pongTimeout: null,
  };
  satellites.set(fingerprint, sat);
  broadcastSatellitesChanged();
  connectToSatellite(sat);

  appLog('core:annex-client', 'info', 'Paired with satellite', { meta: { fingerprint, alias } });
  return { success: true, alias, fingerprint };
}

function pinnedJsonPost(host: string, port: number, urlPath: string, tlsOptions: tls.ConnectionOptions, data: unknown): Promise<{ status: number; body: string }> {
  const json = JSON.stringify(data);
  return new Promise((resolve, reject) => {
    const req = https.request(`https://${bracketHost(host)}:${port}${urlPath}`, {
      ...tlsOptions,
      method: 'POST',
      agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json), [ANNEX_CLIENT_HEADER]: serializeAnnexClientHeader(localAnnexClientInfo())! },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => { chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.setTimeout(10_000, () => { req.destroy(); reject(new Error('Timed out pairing with that computer')); });
    req.write(json);
    req.end();
  });
}

/**
 * Forget all satellites: disconnect all, remove all peers, clear all state.
 * Used for purging all client-side annex config.
 */
export function forgetAllSatellites(): void {
  appLog('core:annex-client', 'info', 'Forgetting all satellites');
  for (const sat of satellites.values()) disconnectSatellite(sat);
  disposeAllMirrors();
  satellites.clear();
  reachableMachines.clear();
  networkChannel.closeAll('out');
  annexControl.closeAll('out');
  // Only our satellites: devices that control this machine are managed in Annex settings.
  for (const peer of annexPeers.listPeers()) {
    if (peer.role === 'controller') continue;
    // A network member is removed everywhere, not just here (#3061).
    membership.noteLocalRemoval(peer.fingerprint);
    annexPeers.removePeer(peer.fingerprint);
  }
  probedCertificates.clear();
  discoveredServices.clear();
  broadcastSatellitesChanged();
  broadcastDiscoveredChanged();
}

export function scan(): void {
  // Clear discovered services on rescan so stale entries are dropped
  discoveredServices.clear();
  broadcastDiscoveredChanged();
  stopDiscovery();
  startDiscovery();
}

/**
 * Revalidate satellite connections after power resume.
 */
export function resumeAllConnections(): void {
  // Waking never starts the client: with Connect to satellites off there's nothing to resume.
  if (!annexSettings.getSettings().enableClient) return;
  for (const sat of satellites.values()) {
    // An address announced before sleep may be another network's.
    sat.discovered = null;
    // Pairing/pin stops need an explicit repair. A clock stop retains the
    // existing single pinned retry on wake; TLS must accept it before open.
    if (sat.needsPairing || (sat.halt && sat.halt !== 'clock')) continue;
    if (sat.state === 'disconnected' || sat.state === 'connected' || sat.state === 'connecting') {
      // A pre-sleep socket (including an unfinished upgrade) is not proof of
      // reachability on the network we woke onto. Retire it before dialing.
      disconnectSatellite(sat);
      resetReconnect(sat);
      sat.candidateIndex = 0;
      annexLinkHealth.record(sat.fingerprint, 'events', 'out', 'reconnect');
      useCandidate(sat, candidatesFor(sat));
      connectToSatellite(sat);
    }
  }
  restorePairedSatellites();
  // Also restart discovery in case mDNS state was lost
  scan();
}

let stopControlRouteWatch: (() => void) | null = null;
let stopControllerReadWatch: (() => void) | null = null;

function startControlConnections(): void {
  if (stopControlRouteWatch) { annexControl.refreshConnections(); return; }
  annexControl.setConnectionSource({
    plans: () => {
      const settings = annexSettings.getSettings();
      const identity = annexIdentity.getIdentity();
      if (!settings.enableClient || !annexSettings.networkEnabled(settings) || !identity) return [];
      const peers = annexPeers.listPeers();
      return peers.filter((peer) => peer.role === 'member' && peer.kind === 'desktop' && !peer.networkPending
        && !annexPeers.peerNeedsPairing(peer) && !satellites.get(peer.fingerprint)?.halt
        && !satellites.get(peer.fingerprint)?.needsPairing).flatMap((peer) => {
        if (!peer.tlsCertificateFingerprint) return [];
        const discovered = satellites.get(peer.fingerprint)?.discovered;
        const others = peers.filter((other) => other.fingerprint !== peer.fingerprint)
          .map((other) => ({ alias: other.alias, routes: savedLoopbackRoutes(other) }));
        return [{
          fingerprint: peer.fingerprint,
          pin: peer.tlsCertificateFingerprint,
          trust: JSON.stringify(annexPeers.trustOf(peer)),
          localFingerprint: identity.fingerprint,
          routes: peerRoutes(peer, {
            localFingerprint: identity.fingerprint,
            discovered: discovered ? { ...discovered, fingerprint: peer.fingerprint } : undefined,
          }).filter((route) => !routeCollision(route, ownListenerPorts(), others)),
          tlsOptions: () => pinnedTlsOptionsFor(peer.fingerprint),
        }];
      });
    },
    autoReconnect: () => annexSettings.getSettings().autoReconnect,
  });
  stopControlRouteWatch = onDevicesChanged(() => annexControl.refreshConnections());
}

export function startClient(): void {
  controllerReadsRunning = true;
  stopControllerReadWatch ??= onDevicePresenceChanged(() => {
    for (const key of controllerReadObservations.keys()) getControllerReadObservation(key);
    for (const lease of controllerReads) if (!controllerReadCurrent(lease)) lease.controller.abort();
    reconcileSatelliteStreams();
  });
  startControlConnections();
  startDiscovery();
  restorePairedSatellites();
  reconcileSatelliteStreams();
}

export function stopClient(): void {
  controllerReadsRunning = false;
  // Instructions admissions belong to an original live document/transport, never a restarted client.
  for (const [id, record] of hostOperationLeases) if (record.instructions) hostOperationLeases.delete(id);
  abortSatelliteRequests();
  for (const sat of satellites.values()) retireSatelliteStream(sat);
  abortControllerReads();
  controllerReadObservations.clear();
  pausedControllerReads.clear();
  stopControllerReadWatch?.();
  stopControllerReadWatch = null;
  stopControlRouteWatch?.();
  stopControlRouteWatch = null;
  annexControl.setConnectionSource(null);
  // Disconnect all satellites
  for (const sat of satellites.values()) disconnectSatellite(sat);
  disposeAllMirrors();
  satellites.clear();
  reachableMachines.clear();
  discoveredServices.clear();
  networkChannel.closeAll('out');
  annexControl.closeAll('out');
  stopDiscovery();
  flushPeerObservations();
}

/** For testing only: register a connected satellite without a socket. */
export function _addConnectedSatelliteForTesting(fingerprint: string, snapshot: SatelliteSnapshot | null = null): void {
  satellites.set(fingerprint, {
    id: fingerprint,
    alias: fingerprint,
    icon: '',
    color: '',
    fingerprint,
    state: 'connected',
    host: '127.0.0.1',
    mainPort: 1,
    pairingPort: 1,
    snapshot,
    lastError: null,
    ws: null,
    reconnectTimer: null,
    reconnectAttempt: 0,
    needsPairing: false,
    heartbeatInterval: null,
    pongTimeout: null,
  });
}

/** For testing only: handle a message as if it arrived on a satellite's socket. */
export function _receiveSatelliteMessageForTesting(fingerprint: string, msg: Record<string, unknown>): void {
  const sat = satellites.get(fingerprint);
  if (sat) handleSatelliteMessage(sat, msg);
}

/** For testing only: mark a connected satellite disconnected. */
export function _receiveSatelliteDisconnectForTesting(fingerprint: string): void {
  const sat = satellites.get(fingerprint);
  if (sat) setState(sat, 'disconnected');
}

/** Dedicated selected-host OS availability requests; a PATCH is never retried. */
export async function requestHostAvailability(fingerprint: string, signal?: AbortSignal): Promise<HostAvailability> {
  return requestAvailability(fingerprint, undefined, signal) as Promise<HostAvailability>;
}
export async function patchHostAvailability(fingerprint: string, change: HostAvailabilityChange, signal?: AbortSignal): Promise<HostAvailabilityResult> {
  return requestAvailability(fingerprint, change, signal) as Promise<HostAvailabilityResult>;
}
async function requestAvailability(fingerprint: string, change?: HostAvailabilityChange, signal?: AbortSignal): Promise<HostAvailability | HostAvailabilityResult> {
  const response = await requestSatelliteRaw(fingerprint, { method: change ? 'PATCH' : 'GET', path: '/api/v1/app/availability',
    timeoutMs: 15_000, maxResponseBytes: 16 * 1024, signal,
    ...(change && { body: JSON.stringify(change), headers: { 'content-type': 'application/json' } }),
  });
  if (response.status !== 200) throw new Error(response.status === 404 ? 'availability_not_supported' : response.status === 409 ? 'availability_changed' : 'availability_unconfirmed');
  const value = JSON.parse(response.body.toString('utf8'));
  if (change ? !value || !['applied', 'unchanged', 'unconfirmed'].includes(value.outcome) || !isHostAvailability(value.availability)
    || value.reason !== undefined && !['os-approval-required', 'os-state-unconfirmed', 'os-change-unconfirmed'].includes(value.reason) : !isHostAvailability(value)) {
    throw new Error('availability_unconfirmed');
  }
  return value;
}
/** Dedicated human relationship requests share the existing pinned direct/reverse transport. */
function relationshipClientFor(fingerprint: string) {
  const sat = satelliteFor(fingerprint);
  const current = sat && captureDetailsRead(sat);
  if (!sat || !current || !current()) throw new Error('relationship_host_unavailable');
  const original = sat.fingerprint;
  return new RemoteRelationshipClient({ current, request: (method, urlPath, body) => requestSatelliteRaw(original, {
    method, path: urlPath, timeoutMs: 10_000, maxResponseBytes: 2 * 1024 * 1024,
    ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  }) });
}
export const requestRelationshipView = (host: string, selection: RelationshipSelection) => relationshipClientFor(host).read(selection);
export const requestRelationshipAdmit = (host: string, selection: RelationshipSelection, readToken: string, action: RelationshipAction) => relationshipClientFor(host).admit(selection, readToken, action);
export const requestRelationshipSubmit = (host: string, admission: RelationshipAdmission) => relationshipClientFor(host).submit(admission);
export const requestRelationshipStatus = (host: string, admission: RelationshipAdmission) => relationshipClientFor(host).status(admission);

async function agentHelperTemplateRequest(host: string, route: string, body?: unknown): Promise<unknown> {
  const response = await requestSatelliteRaw(host, { method: body === undefined ? 'GET' : 'POST', path: `/api/v1/${route}`,
    ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), timeoutMs: 30_000, maxResponseBytes: AGENT_HELPER_TEMPLATE_LIMITS.responseBytes });
  if (response.status !== 200 && response.status !== 202) {
    let code = response.status === 404 ? 'agent_helper_template_not_supported_or_outcome_unknown' : 'agent_helper_template_request_refused';
    try { const raw = JSON.parse(response.body.toString('utf8')); if (typeof raw.error === 'string' && /^agent_helper_template_[a-z_]{1,80}$/.test(raw.error)) code = raw.error; }
    catch { /* telemetry-exempt: no arbitrary host error/path is exposed. */ }
    throw new Error(code);
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.body)); }
  catch { throw new Error('agent_helper_template_invalid_response'); }
}
const helperTemplateRoute = (target: AgentHelperTemplateTarget) => `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/helper-template`;
const agentHelperAdmissions = new Map<string, { host: string; target: AgentHelperTemplateTarget; token: string; current: () => boolean; expires: number; used: boolean }>();
let agentHelperAdmissionsPending = 0;
export async function requestAgentHelperTemplate(host: string, target: AgentHelperTemplateTarget) {
  const result = await agentHelperTemplateRequest(host, helperTemplateRoute(target));
  if (!isAgentHelperTemplateView(result, target)) throw new Error('agent_helper_template_invalid_response'); return result;
}
export async function admitAgentHelperTemplate(host: string, change: AgentHelperTemplateChange) {
  for (const [id, record] of agentHelperAdmissions) if (record.expires <= performance.now()) agentHelperAdmissions.delete(id);
  if (agentHelperAdmissions.size + agentHelperAdmissionsPending >= AGENT_HELPER_TEMPLATE_LIMITS.records) throw new Error('agent_helper_template_busy');
  const fingerprint = host.toLowerCase(), satellite = satelliteFor(fingerprint);
  const via = directSatelliteReady(fingerprint) ? 'direct' : reverseControllerReadReady(fingerprint) ? 'reverse' : undefined;
  if (!via) throw new Error('agent_helper_template_transport_retired');
  const lease: SatelliteRequestLease = { fingerprint, via, trust: controllerReadTrust(fingerprint), satellite,
    connectionEpoch: satellite ? connectionEpochs.get(satellite.id) ?? 0 : 0, linkEpoch: annexControl.getAcceptedLinkEpoch(fingerprint), controller: new AbortController() };
  const expires = performance.now() + AGENT_HELPER_TEMPLATE_LIMITS.admissionMs;
  agentHelperAdmissionsPending++;
  try {
    const { target, ...body } = change;
    const result = await agentHelperTemplateRequest(host, `${helperTemplateRoute(target)}/reviews`, body);
    if (!isAgentHelperTemplateAdmission(result)) throw new Error('agent_helper_template_invalid_response');
    if (!satelliteRequestCurrent(lease)) throw new Error('agent_helper_template_transport_retired');
    agentHelperAdmissions.set(result.operation, { host: fingerprint, target: structuredClone(target), token: result.admission, current: () => satelliteRequestCurrent(lease), expires, used: false });
    return result;
  } finally { agentHelperAdmissionsPending--; }
}
export async function submitAgentHelperTemplate(host: string, target: AgentHelperTemplateTarget, admission: AgentHelperTemplateAdmission) {
  const lease = agentHelperAdmissions.get(admission.operation);
  if (!lease || lease.used || lease.host !== host.toLowerCase() || lease.token !== admission.admission || !sameAgentHelperTemplateTarget(lease.target, target)
    || lease.expires <= performance.now() || !lease.current()) throw new Error('agent_helper_template_transport_retired');
  lease.used = true;
  const result = await agentHelperTemplateRequest(host, 'agent-helper-template/operations', { operation: admission.operation, admission: admission.admission });
  if (!isAgentHelperTemplateReceipt(result, target, admission.operation)) throw new Error('agent_helper_template_invalid_response'); return result;
}
export async function requestAgentHelperTemplateOutcome(host: string, target: AgentHelperTemplateTarget, operation: string) {
  const result = await agentHelperTemplateRequest(host, `agent-helper-template/operations/${encodeURIComponent(operation)}`);
  if (!isAgentHelperTemplateReceipt(result, target, operation)) throw new Error('agent_helper_template_invalid_response'); return result;
}

/** Each call uses one original authenticated transport lease; never retries a mutation or returns a dial. */
async function soundPackImportRequest(host: string, route: string, body?: unknown): Promise<unknown> {
  const response = await requestSatelliteRaw(host, { method: body === undefined ? 'GET' : 'POST', path: `/api/v1/sound-pack-imports${route}`,
    ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), timeoutMs: 30_000, maxResponseBytes: 128 * 1024 });
  if (response.status !== 200 && response.status !== 202) {
    let code = response.status === 404 ? 'sound_pack_not_supported_or_outcome_unknown' : 'sound_pack_request_refused';
    try { const raw: unknown = JSON.parse(response.body.toString('utf8')); if (raw && typeof raw === 'object' && 'error' in raw
      && typeof raw.error === 'string' && /^sound_pack_[a-z_]{1,80}$/.test(raw.error)) code = raw.error; }
    catch { /* telemetry-exempt: arbitrary host errors are never shown. */ }
    throw new Error(code);
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.body)); }
  catch { throw new Error('sound_pack_invalid_response'); }
}
export async function requestSoundPackImportCapabilities(host: string) {
  const result = await soundPackImportRequest(host, '/capabilities');
  if (!isSoundPackImportCapabilities(result)) throw new Error('sound_pack_invalid_response');
  return result;
}
export async function requestSoundPackImportCatalog(host: string) {
  const result = await soundPackImportRequest(host, '');
  if (!isSoundPackImportCatalog(result)) throw new Error('sound_pack_invalid_response');
  return result;
}
const soundPackReviewLeases = new Map<string, { host: string; token: string; current: () => boolean; expires: number; used: boolean }>();
export async function reviewSoundPackImport(host: string, input: SoundPackImportInput) {
  for (const [id, entry] of soundPackReviewLeases) if (entry.expires <= performance.now()) soundPackReviewLeases.delete(id);
  if (soundPackReviewLeases.size >= 128) throw new Error('sound_pack_import_busy');
  const fingerprint = host.toLowerCase(), satellite = satelliteFor(fingerprint);
  const via = directSatelliteReady(fingerprint) ? 'direct' : reverseControllerReadReady(fingerprint) ? 'reverse' : undefined;
  if (!via) throw new Error('sound_pack_transport_retired');
  const lease: SatelliteRequestLease = { fingerprint, via, trust: controllerReadTrust(fingerprint), satellite,
    connectionEpoch: satellite ? connectionEpochs.get(satellite.id) ?? 0 : 0,
    linkEpoch: annexControl.getAcceptedLinkEpoch(fingerprint), controller: new AbortController() };
  const expires = performance.now() + 5 * 60_000;

  const result = await soundPackImportRequest(host, '/reviews', input);
  if (!isSoundPackImportAdmission(result, input)) throw new Error('sound_pack_invalid_response');
  if (!satelliteRequestCurrent(lease)) throw new Error('sound_pack_transport_retired');
  soundPackReviewLeases.set(result.operation, { host: fingerprint, token: result.admission, current: () => satelliteRequestCurrent(lease), expires, used: false });
  return result;
}
export async function submitSoundPackImport(host: string, input: SoundPackImportCommit) {
  const lease = soundPackReviewLeases.get(input.operation);
  if (!lease || lease.host !== host.toLowerCase() || lease.token !== input.admission || lease.used || lease.expires <= performance.now() || !lease.current()) throw new Error('sound_pack_transport_retired');
  lease.used = true; // Even a lost result permits only a GET, never a second POST from this admission.
  const result = await soundPackImportRequest(host, '/operations', { operation: input.operation, admission: input.admission });
  if (!isSoundPackImportReceipt(result, input.operation)) throw new Error('sound_pack_invalid_response');
  return result;
}
export async function requestSoundPackImportOutcome(host: string, operation: string) {
  const result = await soundPackImportRequest(host, `/operations/${encodeURIComponent(operation)}`);
  if (!isSoundPackImportReceipt(result, operation)) throw new Error('sound_pack_invalid_response');
  return result;
}

/** Explicit human request only. A lost reply is uncertain; never retry a POST. */
export async function requestPairingRecovery(fingerprint: string, request: import('../../shared/annex-pairing-recovery').PairingRecoveryRequest,
  signal?: AbortSignal): Promise<import('../../shared/annex-pairing-recovery').PairingRecoveryResult> {
  const trust = controllerReadTrust(fingerprint), pin = annexPeers.getPeer(fingerprint)?.tlsCertificateFingerprint;
  const response = await requestSatelliteRaw(fingerprint, { method: 'POST', path: '/api/v1/annex/pairing/recovery',
    body: JSON.stringify(request), headers: { 'content-type': 'application/json' }, timeoutMs: 15_000, maxResponseBytes: 16 * 1024, signal });
  if (signal?.aborted || !trust || controllerReadTrust(fingerprint) !== trust) throw new Error('pairing_recovery_unconfirmed');
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.body)); }
  catch { throw new Error('pairing_recovery_unconfirmed'); } // Never propagate a parser's secret-bearing response excerpt.
  if (response.status === 409 && value?.outcome === 'unconfirmed' && Object.keys(value).length === 1) return { outcome: 'unconfirmed' };
  if (response.status === 409 && value?.outcome === 'refused' && ['retired', 'unavailable', 'paused'].includes(value.reason)) return { outcome: 'refused', reason: value.reason };
  const code = value?.code;
  const parts = typeof code?.pairingUrl === 'string' && code.pairingUrl.length <= 8192 ? parsePairingUrl(code.pairingUrl) : null;
  if (response.status !== 200 || value?.outcome !== 'ready' || code?.version !== 1 || !parts
    || parts.fingerprint !== fingerprint.toLowerCase() || !annexTls.sameCertificateFingerprint(parts.certFingerprint, pin)
    || code.port !== parts.port || JSON.stringify(code.pairingHosts) !== JSON.stringify(parts.hosts)
    || !Number.isSafeInteger(code.expiresAt) || code.expiresAt <= Date.now() || code.expiresAt > Date.now() + 10 * 60_000 + 5000) {
    throw new Error('pairing_recovery_unconfirmed');
  }
  // Copy only the known bounded fields. Never return arbitrary host content.
  return { outcome: 'ready', code: { version: 1, pairingUrl: code.pairingUrl, pairingHosts: parts.hosts, port: parts.port, expiresAt: code.expiresAt } };
}

/** Original selected host and controller lifetime, through the normal direct/reverse transport. */
function handoffPolicyClientFor(fingerprint: string, humanCurrent: () => void) {
  const satellite = satelliteFor(fingerprint), original = satellite && captureDetailsRead(satellite);
  const current = () => { humanCurrent(); return !!original && original(); };
  if (!satellite || !current()) throw new Error('handoff_policy_host_unavailable');
  const host = satellite.fingerprint;
  return new HandoffPolicyClient({ current, request: (method, url, body) => requestSatelliteRaw(host, {
    method, path: url, timeoutMs: 10_000, maxResponseBytes: 128 * 1024,
    ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  }) });
}
export const requestHandoffPolicy = (host: string, projectId: string, current: () => void) => handoffPolicyClientFor(host, current).read(projectId);
export const submitHandoffPolicy = (host: string, intent: HandoffPolicyIntent, change: HandoffPolicyChange, current: () => void) => handoffPolicyClientFor(host, current).submit(intent, change);
export const requestHandoffPolicyOutcome = (host: string, intent: HandoffPolicyIntent, current: () => void) => handoffPolicyClientFor(host, current).status(intent);

// ---------------------------------------------------------------------------
// Reviewed host operations (HOST-15): agent icons and folder settings. Each review is bound to the
// original authenticated transport lease; a submit uses it once; a lost reply is recovered by GET only.
// ---------------------------------------------------------------------------
async function hostOperationRequest(host: string, prefix: string, route: string, maxResponseBytes: number, body?: unknown, document?: InstructionDocumentScope): Promise<unknown> {
  document?.current();
  const response = await requestSatelliteRaw(host, { method: body === undefined ? 'GET' : 'POST', path: `/api/v1/${route}`,
    ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), timeoutMs: 60_000, maxResponseBytes,
    ...(document && { signal: document.signal }) });
  document?.current();
  if (response.status !== 200 && response.status !== 202) {
    let code = response.status === 404 ? `${prefix}_not_supported_or_outcome_unknown` : `${prefix}_request_refused`;
    try { const raw: unknown = JSON.parse(response.body.toString('utf8')); if (raw && typeof raw === 'object' && 'error' in raw
      && typeof raw.error === 'string' && raw.error.startsWith(`${prefix}_`) && /^[a-z_]{1,100}$/.test(raw.error)) code = raw.error; }
    catch { /* telemetry-exempt: arbitrary host errors and paths are never shown. */ }
    throw new Error(code);
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.body)); }
  catch { throw new Error(`${prefix}_invalid_response`); }
}
/** Main-only physical document witness. The nonce is never accepted from a renderer or sent to a host. */
export interface InstructionDocumentScope { nonce: string; signal: AbortSignal; current(): void }
interface InstructionLeaseOwner { document: string; statusExpires: number }
const hostOperationLeases = new Map<string, { host: string; prefix: string; subject: unknown; token: string; current: () => boolean; expires: number; used: boolean; instructions?: InstructionLeaseOwner }>();
const instructionProofKey = randomBytes(32);
// Object identity is private too: replacing a same-id satellite must not revive an old view.
const instructionTransportIdentities = new WeakMap<SatelliteConnectionInternal, string>();
function instructionTransport(host: string): SatelliteRequestLease {
  const fingerprint = host.toLowerCase(), satellite = satelliteFor(fingerprint);
  const via = directSatelliteReady(fingerprint) ? 'direct' : reverseControllerReadReady(fingerprint) ? 'reverse' : undefined;
  if (!via) throw new Error('agent_instructions_transport_retired');
  const lease: SatelliteRequestLease = { fingerprint, via, trust: controllerReadTrust(fingerprint), satellite,
    connectionEpoch: satellite ? connectionEpochs.get(satellite.id) ?? 0 : 0, linkEpoch: annexControl.getAcceptedLinkEpoch(fingerprint), controller: new AbortController() };
  if (!satelliteRequestCurrent(lease)) throw new Error('agent_instructions_transport_retired');
  return lease;
}
function instructionReadProof(lease: SatelliteRequestLease, document: InstructionDocumentScope, target: AgentInstructionsTarget | TemplateTarget, revision: string): string {
  document.current();
  if (document.signal.aborted || !satelliteRequestCurrent(lease)) throw new Error('agent_instructions_transport_retired');
  let identity: string | undefined;
  if (lease.satellite) {
    identity = instructionTransportIdentities.get(lease.satellite);
    if (!identity) { identity = randomBytes(16).toString('hex'); instructionTransportIdentities.set(lease.satellite, identity); }
  }
  return createHmac('sha256', instructionProofKey).update(JSON.stringify([lease.fingerprint, lease.via, lease.trust, identity,
    lease.connectionEpoch, lease.via === 'reverse' ? lease.linkEpoch : 0, document.nonce, ...('projectId' in target ? [target.projectId, target.agentId, 'name' in target ? target.name : null] : [{ feature: MANAGED_TEMPLATES_PREFIX, templateId: target.templateId ?? null }, null, null]), revision])).digest('hex');
}
function instructionDocumentCurrent(document: InstructionDocumentScope): boolean {
  try { document.current(); return !document.signal.aborted; }
  catch {
    // telemetry-exempt: retired document; never log its private nonce or response.
    return false;
  }
}
let hostOperationsPending = 0;
async function reviewHostOperation(host: string, prefix: string, route: string, subject: unknown, body: unknown, maxResponseBytes: number, valid: (v: unknown) => v is { operation: string; admission: string },
  instruction?: { document: InstructionDocumentScope; readProof: string; target: AgentInstructionsTarget | TemplateTarget; revision: string }) {
  for (const [id, record] of hostOperationLeases) if ((record.instructions && record.used ? record.instructions.statusExpires : record.expires) <= performance.now()) hostOperationLeases.delete(id);
  if (hostOperationLeases.size + hostOperationsPending >= HOST_OPERATION_LIMITS.records) throw new Error(`${prefix}_busy`);
  const fingerprint = host.toLowerCase(), satellite = satelliteFor(fingerprint);
  const via = directSatelliteReady(fingerprint) ? 'direct' : reverseControllerReadReady(fingerprint) ? 'reverse' : undefined;
  if (!via) throw new Error(`${prefix}_transport_retired`);
  const lease: SatelliteRequestLease = { fingerprint, via, trust: controllerReadTrust(fingerprint), satellite,
    connectionEpoch: satellite ? connectionEpochs.get(satellite.id) ?? 0 : 0, linkEpoch: annexControl.getAcceptedLinkEpoch(fingerprint), controller: new AbortController() };
  if (instruction) {
    const proof = instruction.readProof;
    if (!([AGENT_INSTRUCTIONS_ERROR_PREFIX, AGENT_PROVIDER_SKILLS_ERROR_PREFIX, AGENT_PROVIDER_MCP_ERROR_PREFIX, AGENT_PERMISSIONS_ERROR_PREFIX, MANAGED_SETUP_PREFIX, MANAGED_PARTS_PREFIX, MANAGED_TEMPLATES_PREFIX, MANAGED_SKILLS_PREFIX, MANAGED_MCPS_PREFIX] as string[]).includes(prefix) || !/^[a-f0-9]{64}$/.test(proof)
      || !timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(instructionReadProof(lease, instruction.document, instruction.target, instruction.revision), 'hex'))) throw new Error(`${prefix}_read_retired`);
  }
  const expires = performance.now() + HOST_OPERATION_LIMITS.admissionMs;
  hostOperationsPending++;
  try {
    const result = await hostOperationRequest(host, prefix, route, maxResponseBytes, body, instruction?.document);
    if (!valid(result)) throw new Error(`${prefix}_invalid_response`);
    if (!satelliteRequestCurrent(lease)) throw new Error(`${prefix}_transport_retired`);
    hostOperationLeases.set(result.operation, { host: fingerprint, prefix, subject: structuredClone(subject), token: result.admission,
      current: () => satelliteRequestCurrent(lease) && (!instruction || instructionDocumentCurrent(instruction.document)), expires, used: false,
      ...(instruction && { instructions: { document: instruction.document.nonce, statusExpires: expires } }) });
    return result;
  } finally { hostOperationsPending--; }
}
async function submitHostOperation(host: string, prefix: string, route: string, subject: unknown, same: (a: never, b: never) => boolean, commit: { operation: string; admission: string }, document?: InstructionDocumentScope, maxResponseBytes: number = HOST_OPERATION_LIMITS.responseBytes) {
  const lease = hostOperationLeases.get(commit.operation);
  if (!lease || lease.used || lease.host !== host.toLowerCase() || lease.prefix !== prefix || lease.token !== commit.admission
    || !(same as (a: unknown, b: unknown) => boolean)(lease.subject, subject) || lease.expires <= performance.now() || !lease.current()
    || lease.instructions && (!document || document.nonce !== lease.instructions.document || !instructionDocumentCurrent(document))) throw new Error(`${prefix}_transport_retired`);
  lease.used = true; // Even a lost result permits only a GET, never a second POST from this admission.
  if (lease.instructions) lease.instructions.statusExpires = performance.now() + HOST_OPERATION_LIMITS.receiptMs;
  return hostOperationRequest(host, prefix, route, maxResponseBytes, { operation: commit.operation, admission: commit.admission }, document);
}

/** Read-only, original window/pair/transport-bound; never grants review or submit authority. */
export async function requestNotificationSettings(host: string, document: InstructionDocumentScope): Promise<RemoteNotificationSnapshot> {
  const lease = instructionTransport(host); document.current();
  const result = await hostOperationRequest(host, 'notification_settings', 'app/notification-settings', 8192, undefined, document);
  document.current();
  if (!satelliteRequestCurrent(lease)) throw new Error('notification_settings_transport_retired');
  if (!isRemoteNotificationSnapshot(result)) throw new Error('notification_settings_invalid_response');
  return result;
}
export async function requestManagedLibrary(host: string, query: ManagedLibraryQuery, document: InstructionDocumentScope): Promise<ManagedLibraryPage> {
  if (!isManagedLibraryQuery(query)) throw new Error('managed_library_invalid');
  const lease = instructionTransport(host); document.current();
  const params = new URLSearchParams({ kind: query.kind });
  if (query.offset !== undefined) params.set('offset', String(query.offset));
  if (query.selection !== undefined) params.set('selection', query.selection);
  const result = await hostOperationRequest(host, 'managed_library', `app/managed-library?${params}`, MANAGED_LIBRARY_LIMITS.responseBytes, undefined, document);
  document.current();
  if (!satelliteRequestCurrent(lease)) throw new Error('managed_library_transport_retired');
  if (!isManagedLibraryPage(result) || result.state === 'recorded' && (result.kind !== query.kind || result.offset !== (query.offset ?? 0) || query.selection !== undefined && result.selection !== query.selection)) throw new Error('managed_library_invalid_response');
  return result;
}
export async function requestAgentAppDefaults(host: string, document: InstructionDocumentScope): Promise<AgentAppDefaultsSnapshot> {
  const lease = instructionTransport(host); document.current();
  const result = await hostOperationRequest(host, 'agent_app_defaults', 'app/agent-defaults', AGENT_APP_DEFAULTS_LIMITS.responseBytes, undefined, document);
  document.current();
  if (!satelliteRequestCurrent(lease)) throw new Error('agent_app_defaults_transport_retired');
  if (!isAgentAppDefaultsSnapshot(result)) throw new Error('agent_app_defaults_invalid_response');
  return result;
}
export async function requestOtherAppPreferences(host: string, document: InstructionDocumentScope): Promise<OtherAppPreferences> {
  const lease = instructionTransport(host); document.current();
  const result = await hostOperationRequest(host, 'other_app_preferences', 'app/other-preferences', OTHER_APP_PREFERENCES_LIMITS.responseBytes, undefined, document);
  document.current();
  if (!satelliteRequestCurrent(lease)) throw new Error('other_app_preferences_transport_retired');
  if (!isOtherAppPreferences(result)) throw new Error('other_app_preferences_invalid_response');
  return result;
}
export async function requestAgentInstructions(host: string, target: AgentInstructionsTarget, document: InstructionDocumentScope): Promise<LocalAgentInstructionsView> {
  if (!isAgentInstructionsTarget(target)) throw new Error('agent_instructions_invalid');
  const lease = instructionTransport(host); document.current();
  const result = await hostOperationRequest(host, AGENT_INSTRUCTIONS_ERROR_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/instructions`, AGENT_INSTRUCTIONS_LIMITS.encodedBytes, undefined, document);
  if (!isAgentInstructionsView(result, target)) throw new Error('agent_instructions_invalid_response');
  return { ...result, readProof: instructionReadProof(lease, document, target, result.revision) };
}
export async function reviewAgentInstructions(host: string, change: LocalAgentInstructionsChange, document: InstructionDocumentScope) {
  const { readProof, ...raw } = change;
  if (!isAgentInstructionsChange(raw) || typeof readProof !== 'string') throw new Error('agent_instructions_invalid');
  const { target, ...body } = raw;
  const result = await reviewHostOperation(host, AGENT_INSTRUCTIONS_ERROR_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/instructions/reviews`, target, body,
    AGENT_INSTRUCTIONS_LIMITS.encodedBytes, (v): v is { operation: string; admission: string } => isAgentInstructionsAdmission(v, raw),
    { document, readProof, target, revision: raw.revision });
  if (!isAgentInstructionsAdmission(result, raw)) throw new Error('agent_instructions_invalid_response');
  return result;
}
export async function submitAgentInstructions(host: string, target: AgentInstructionsTarget, commit: { operation: string; admission: string }, document: InstructionDocumentScope) {
  const result = await submitHostOperation(host, AGENT_INSTRUCTIONS_ERROR_PREFIX, 'agent-instructions/operations', target, sameAgentInstructionsTarget, commit, document);
  if (!isAgentInstructionsReceipt(result, target, commit.operation)) throw new Error('agent_instructions_invalid_response');
  return result;
}
export async function requestAgentInstructionsOutcome(host: string, target: AgentInstructionsTarget, operation: string, document: InstructionDocumentScope) {
  const lease = hostOperationLeases.get(operation);
  if (!lease || lease.prefix !== AGENT_INSTRUCTIONS_ERROR_PREFIX || lease.host !== host.toLowerCase() || !lease.instructions || !lease.used
    || lease.instructions.document !== document.nonce || !instructionDocumentCurrent(document) || !lease.current() || lease.instructions.statusExpires <= performance.now()
    || !sameAgentInstructionsTarget(lease.subject as AgentInstructionsTarget, target)) throw new Error('agent_instructions_transport_retired');
  const result = await hostOperationRequest(host, AGENT_INSTRUCTIONS_ERROR_PREFIX, `agent-instructions/operations/${encodeURIComponent(operation)}`, HOST_OPERATION_LIMITS.responseBytes, undefined, document);
  if (!lease.current() || !isAgentInstructionsReceipt(result, target, operation)) throw new Error('agent_instructions_invalid_response');
  return result;
}
const templatesRoute = (target: TemplateTarget) => `app/managed-templates/${target.templateId ? `templates/${encodeURIComponent(target.templateId)}` : 'new'}`;
export async function requestManagedTemplates(host: string, target: TemplateTarget, document: InstructionDocumentScope): Promise<LocalTemplateView> {
  if (!isTemplateTarget(target)) throw new Error('managed_templates_invalid');
  const lease = instructionTransport(host); document.current();
  const result = await hostOperationRequest(host, MANAGED_TEMPLATES_PREFIX, templatesRoute(target), MANAGED_TEMPLATES_BYTES, undefined, document);
  if (!isTemplateView(result, target)) throw new Error('managed_templates_invalid_response');
  return { ...result, readProof: instructionReadProof(lease, document, target, result.revision) };
}
export async function reviewManagedTemplates(host: string, change: LocalTemplateChange, document: InstructionDocumentScope) {
  const { readProof, ...raw } = change;
  if (!isTemplateChange(raw) || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('managed_templates_invalid');
  const { target, ...body } = raw;
  const result = await reviewHostOperation(host, MANAGED_TEMPLATES_PREFIX, templatesRoute(target) + '/reviews', target, body, MANAGED_TEMPLATES_BYTES,
    (v): v is { operation: string; admission: string } => isTemplateAdmission(v, raw), { document, readProof, target, revision: raw.revision });
  if (!isTemplateAdmission(result, raw)) throw new Error('managed_templates_invalid_response'); return result;
}
export async function submitManagedTemplates(host: string, target: TemplateTarget, commit: { operation: string; admission: string }, document: InstructionDocumentScope) {
  const result = await submitHostOperation(host, MANAGED_TEMPLATES_PREFIX, 'managed-templates/operations', target, sameTemplateTarget, commit, document, MANAGED_TEMPLATES_BYTES);
  if (!isTemplateReceipt(result, target, commit.operation)) throw new Error('managed_templates_invalid_response'); return result;
}
export async function requestManagedTemplatesOutcome(host: string, target: TemplateTarget, operation: string, document: InstructionDocumentScope) {
  const lease = hostOperationLeases.get(operation);
  if (!lease || lease.prefix !== MANAGED_TEMPLATES_PREFIX || lease.host !== host.toLowerCase() || !lease.instructions || !lease.used
    || lease.instructions.document !== document.nonce || !instructionDocumentCurrent(document) || !lease.current() || lease.instructions.statusExpires <= performance.now()
    || !sameTemplateTarget(lease.subject as TemplateTarget, target)) throw new Error('managed_templates_transport_retired');
  const result = await hostOperationRequest(host, MANAGED_TEMPLATES_PREFIX, `managed-templates/operations/${encodeURIComponent(operation)}`, MANAGED_TEMPLATES_BYTES, undefined, document);
  if (!lease.current() || !isTemplateReceipt(result, target, operation)) throw new Error('managed_templates_invalid_response'); return result;
}

export async function requestManagedSetup(host: string, target: ManagedSetupTarget, document: InstructionDocumentScope): Promise<LocalManagedSetupView> {
  if (!isManagedSetupTarget(target)) throw new Error('managed_setup_invalid');
  const lease = instructionTransport(host); document.current();
  const result = await hostOperationRequest(host, MANAGED_SETUP_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/managed-setup`, MANAGED_SETUP_LIMITS.encodedBytes, undefined, document);
  if (!isManagedSetupView(result, target)) throw new Error('managed_setup_invalid_response');
  return { ...result, readProof: instructionReadProof(lease, document, target, result.revision) };
}
export async function reviewManagedSetup(host: string, change: LocalManagedSetupChange, document: InstructionDocumentScope) {
  const { readProof, ...raw } = change;
  if (!isManagedSetupChange(raw) || typeof readProof !== 'string') throw new Error('managed_setup_invalid');
  const { target, ...body } = raw;
  const result = await reviewHostOperation(host, MANAGED_SETUP_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/managed-setup/reviews`, target, body,
    MANAGED_SETUP_LIMITS.encodedBytes, (v): v is { operation: string; admission: string } => isManagedSetupAdmission(v, raw),
    { document, readProof, target, revision: raw.revision });
  if (!isManagedSetupAdmission(result, raw)) throw new Error('managed_setup_invalid_response');
  return result;
}
export async function submitManagedSetup(host: string, target: ManagedSetupTarget, commit: { operation: string; admission: string }, document: InstructionDocumentScope) {
  const result = await submitHostOperation(host, MANAGED_SETUP_PREFIX, 'managed-setup/operations', target, sameManagedSetupTarget, commit, document);
  if (!isManagedSetupReceipt(result, target, commit.operation)) throw new Error('managed_setup_invalid_response');
  return result;
}
export async function requestManagedSetupOutcome(host: string, target: ManagedSetupTarget, operation: string, document: InstructionDocumentScope) {
  const lease = hostOperationLeases.get(operation);
  if (!lease || lease.prefix !== MANAGED_SETUP_PREFIX || lease.host !== host.toLowerCase() || !lease.instructions || !lease.used
    || lease.instructions.document !== document.nonce || !instructionDocumentCurrent(document) || !lease.current() || lease.instructions.statusExpires <= performance.now()
    || !sameManagedSetupTarget(lease.subject as ManagedSetupTarget, target)) throw new Error('managed_setup_transport_retired');
  const result = await hostOperationRequest(host, MANAGED_SETUP_PREFIX, `managed-setup/operations/${encodeURIComponent(operation)}`, HOST_OPERATION_LIMITS.responseBytes, undefined, document);
  if (!lease.current() || !isManagedSetupReceipt(result, target, operation)) throw new Error('managed_setup_invalid_response');
  return result;
}

/** Main-only proof dimension, never sent in an HTTP body or supplied as a nonce by page code. */
const managedPartsProofTarget = (target: ManagedPartTarget) => ({ ...target, name: JSON.stringify(['block', target.partId ?? null]) });
const managedPartsRoute = (target: ManagedPartTarget) => `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/managed-blocks/${target.partId ? `parts/${encodeURIComponent(target.partId)}` : 'new'}`;
export async function requestManagedParts(host: string, target: ManagedPartTarget, document: InstructionDocumentScope): Promise<LocalManagedPartView> {
  if (!isManagedPartTarget(target)) throw new Error('managed_parts_invalid');
  const lease = instructionTransport(host); document.current();
  const result = await hostOperationRequest(host, MANAGED_PARTS_PREFIX, managedPartsRoute(target), MANAGED_PARTS_LIMITS.encodedBytes, undefined, document);
  if (!isManagedPartView(result, target)) throw new Error('managed_parts_invalid_response');
  return { ...result, readProof: instructionReadProof(lease, document, managedPartsProofTarget(target), result.revision) };
}
export async function reviewManagedParts(host: string, change: LocalManagedPartChange, document: InstructionDocumentScope) {
  const { readProof, ...raw } = change;
  if (!isManagedPartChange(raw) || typeof readProof !== 'string') throw new Error('managed_parts_invalid');
  const { target, ...body } = raw;
  const result = await reviewHostOperation(host, MANAGED_PARTS_PREFIX, managedPartsRoute(target) + '/reviews', target, body,
    MANAGED_PARTS_LIMITS.encodedBytes, (v): v is { operation: string; admission: string } => isManagedPartAdmission(v, raw),
    { document, readProof, target: managedPartsProofTarget(target), revision: raw.revision });
  if (!isManagedPartAdmission(result, raw)) throw new Error('managed_parts_invalid_response');
  return result;
}
export async function submitManagedParts(host: string, target: ManagedPartTarget, commit: { operation: string; admission: string }, document: InstructionDocumentScope) {
  const result = await submitHostOperation(host, MANAGED_PARTS_PREFIX, 'managed-parts/operations', target, sameManagedPartTarget, commit, document);
  if (!isManagedPartReceipt(result, target, commit.operation)) throw new Error('managed_parts_invalid_response');
  return result;
}
export async function requestManagedPartsOutcome(host: string, target: ManagedPartTarget, operation: string, document: InstructionDocumentScope) {
  const lease = hostOperationLeases.get(operation);
  if (!lease || lease.prefix !== MANAGED_PARTS_PREFIX || lease.host !== host.toLowerCase() || !lease.instructions || !lease.used
    || lease.instructions.document !== document.nonce || !instructionDocumentCurrent(document) || !lease.current() || lease.instructions.statusExpires <= performance.now()
    || !sameManagedPartTarget(lease.subject as ManagedPartTarget, target)) throw new Error('managed_parts_transport_retired');
  const result = await hostOperationRequest(host, MANAGED_PARTS_PREFIX, `managed-parts/operations/${encodeURIComponent(operation)}`, HOST_OPERATION_LIMITS.responseBytes, undefined, document);
  if (!lease.current() || !isManagedPartReceipt(result, target, operation)) throw new Error('managed_parts_invalid_response');
  return result;
}

/** Main-only skills proof domain; page code never supplies a transport/document nonce. */
const managedSkillsProofTarget = (target: ManagedPartTarget) => ({ ...target, name: JSON.stringify(['skill', target.partId ?? null]) });
const managedSkillsRoute = (target: ManagedPartTarget) => `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/managed-skills/${target.partId ? `parts/${encodeURIComponent(target.partId)}` : 'new'}`;
export async function requestManagedSkills(host: string, target: ManagedPartTarget, document: InstructionDocumentScope): Promise<LocalManagedSkillView> {
  if (!isManagedPartTarget(target)) throw new Error('managed_skills_invalid');
  const lease = instructionTransport(host), route = managedSkillsRoute(target);
  const current = () => { document.current(); if (!satelliteRequestCurrent(lease)) throw new Error('managed_skills_transport_retired'); };
  current(); const header = await hostOperationRequest(host, MANAGED_SKILLS_PREFIX, route, 2 * 1024 * 1024, undefined, document); current();
  if (!isManagedSkillHeader(header, target)) throw new Error('managed_skills_invalid_response');
  const { payload, ...view } = header;
  if (!payload || !header.part) return { ...view, part: null, readProof: instructionReadProof(lease, document, managedSkillsProofTarget(target), header.revision) };
  const chunks: Buffer[] = []; let offset = 0;
  do {
    const chunk = await hostOperationRequest(host, MANAGED_SKILLS_PREFIX, `${route}/stages/${encodeURIComponent(payload.session)}/chunks?offset=${offset}`, MANAGED_SKILL_CONTROL_BYTES, undefined, document); current();
    if (!isManagedPayloadChunk(chunk) || chunk.offset !== offset || chunk.total !== payload.bytes || chunk.digest !== payload.digest) throw new Error('managed_skills_invalid_response');
    const bytes = Buffer.from(chunk.data, 'base64');
    if (bytes.toString('base64') !== chunk.data || bytes.length !== chunk.next - offset || chunk.next < payload.bytes && chunk.next <= offset) throw new Error('managed_skills_invalid_response');
    chunks.push(bytes); offset = chunk.next;
  } while (offset < payload.bytes);
  const bytes = Buffer.concat(chunks, payload.bytes);
  if (createHash('sha256').update(bytes).digest('hex') !== payload.digest) throw new Error('managed_skills_invalid_response');
  const draft = parseManagedSkillDraft(bytes, { builtin: header.part.builtin, preserve: true }); current();
  if (draft.name !== header.part.name || draft.description !== header.part.description) throw new Error('managed_skills_invalid_response');
  return { ...view, part: { ...header.part, content: draft.content }, readProof: instructionReadProof(lease, document, managedSkillsProofTarget(target), header.revision) };
}
export async function reviewManagedSkills(host: string, change: LocalManagedSkillChange, document: InstructionDocumentScope) {
  if (!isLocalManagedSkillChange(change)) throw new Error('managed_skills_invalid');
  const lease = instructionTransport(host), { target, revision, readProof, action } = change, route = managedSkillsRoute(target);
  const current = () => { document.current(); if (!satelliteRequestCurrent(lease)) throw new Error('managed_skills_transport_retired'); };
  const proof = () => {
    current(); if (!timingSafeEqual(Buffer.from(readProof, 'hex'), Buffer.from(instructionReadProof(lease, document, managedSkillsProofTarget(target), revision), 'hex'))) throw new Error('managed_skills_read_retired');
  };
  proof(); const raw: ManagedSkillChange = { target, revision, action };
  let expected: ReturnType<typeof parseManagedSkillDraft> | undefined;
  if (change.draft) {
    const bytes = Buffer.from(JSON.stringify(change.draft)); expected = parseManagedSkillDraft(bytes); proof();
    const digest = createHash('sha256').update(bytes).digest('hex');
    let stage = await hostOperationRequest(host, MANAGED_SKILLS_PREFIX, route + '/stages', MANAGED_SKILL_CONTROL_BYTES, { revision, bytes: bytes.length, digest }, document); proof();
    if (!isManagedPayloadDescriptor(stage) || stage.mode !== 'write' || stage.state !== 'receiving' || stage.offset !== 0 || stage.bytes !== bytes.length || stage.digest !== digest) throw new Error('managed_skills_invalid_response');
    const session = stage.session;
    for (let offset = 0; offset < bytes.length; offset += MANAGED_PAYLOAD_LIMITS.chunkBytes) {
      const next = Math.min(bytes.length, offset + MANAGED_PAYLOAD_LIMITS.chunkBytes);
      stage = await hostOperationRequest(host, MANAGED_SKILLS_PREFIX, `${route}/stages/${encodeURIComponent(session)}/chunks`, MANAGED_SKILL_CONTROL_BYTES, { offset, data: bytes.subarray(offset, next).toString('base64') }, document); proof();
      if (!isManagedPayloadDescriptor(stage) || stage.session !== session || stage.state !== 'receiving' || stage.mode !== 'write' || stage.bytes !== bytes.length || stage.offset !== next || stage.digest !== digest) throw new Error('managed_skills_invalid_response');
    }
    stage = await hostOperationRequest(host, MANAGED_SKILLS_PREFIX, `${route}/stages/${encodeURIComponent(session)}/seal`, MANAGED_SKILL_CONTROL_BYTES, {}, document); proof();
    if (!isManagedPayloadDescriptor(stage) || stage.session !== session || stage.mode !== 'write' || stage.state !== 'sealed' || stage.bytes !== bytes.length || stage.offset !== bytes.length || stage.digest !== digest) throw new Error('managed_skills_invalid_response');
    raw.stage = { session, digest };
  }
  const { target: _target, ...body } = raw;
  const expectedBytes = expected?.content.files.reduce((n, f) => n + (f.encoding === 'base64' ? Buffer.from(f.content, 'base64').length : Buffer.byteLength(f.content)), 0);
  const result = await reviewHostOperation(host, MANAGED_SKILLS_PREFIX, route + '/reviews', target, body, MANAGED_SKILL_CONTROL_BYTES,
    (v): v is { operation: string; admission: string } => isManagedSkillAdmission(v, raw) && (!expected || v.summary.name === expected.name
      && v.summary.description === expected.description && v.summary.skillName === expected.content.skillName && v.summary.files === expected.content.files.length
      && v.summary.bytes === expectedBytes && v.summary.payloadHash === canonicalHash(expected.content)), { document, readProof, target: managedSkillsProofTarget(target), revision });
  if (!isManagedSkillAdmission(result, raw)) throw new Error('managed_skills_invalid_response');
  return result;
}
export async function submitManagedSkills(host: string, target: ManagedPartTarget, commit: { operation: string; admission: string }, document: InstructionDocumentScope) {
  const result = await submitHostOperation(host, MANAGED_SKILLS_PREFIX, 'managed-skills/operations', target, sameManagedPartTarget, commit, document);
  if (!isManagedSkillReceipt(result, target, commit.operation)) throw new Error('managed_skills_invalid_response'); return result;
}
export async function requestManagedSkillsOutcome(host: string, target: ManagedPartTarget, operation: string, document: InstructionDocumentScope) {
  const lease = hostOperationLeases.get(operation);
  if (!lease || lease.prefix !== MANAGED_SKILLS_PREFIX || lease.host !== host.toLowerCase() || !lease.instructions || !lease.used
    || lease.instructions.document !== document.nonce || !instructionDocumentCurrent(document) || !lease.current() || lease.instructions.statusExpires <= performance.now()
    || !sameManagedPartTarget(lease.subject as ManagedPartTarget, target)) throw new Error('managed_skills_transport_retired');
  const result = await hostOperationRequest(host, MANAGED_SKILLS_PREFIX, `managed-skills/operations/${encodeURIComponent(operation)}`, HOST_OPERATION_LIMITS.responseBytes, undefined, document);
  if (!lease.current() || !isManagedSkillReceipt(result, target, operation)) throw new Error('managed_skills_invalid_response'); return result;
}

/** Main-only skills proof domain; page code never supplies a transport/document nonce. */
const managedMcpsProofTarget = (target: ManagedPartTarget) => ({ ...target, name: JSON.stringify(['mcp', target.partId ?? null]) });
const managedMcpsRoute = (target: ManagedPartTarget) => `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/managed-mcps/${target.partId ? `parts/${encodeURIComponent(target.partId)}` : 'new'}`;
export async function requestManagedMcps(host: string, target: ManagedPartTarget, document: InstructionDocumentScope): Promise<LocalManagedMcpView> {
  if (!isManagedPartTarget(target)) throw new Error('managed_mcps_invalid');
  const lease = instructionTransport(host), route = managedMcpsRoute(target);
  const current = () => { document.current(); if (!satelliteRequestCurrent(lease)) throw new Error('managed_mcps_transport_retired'); };
  current(); const header = await hostOperationRequest(host, MANAGED_MCPS_PREFIX, route, 2 * 1024 * 1024, undefined, document); current();
  if (!isManagedMcpHeader(header, target)) throw new Error('managed_mcps_invalid_response');
  const { payload, ...view } = header;
  if (!payload || !header.part) return { ...view, part: null, readProof: instructionReadProof(lease, document, managedMcpsProofTarget(target), header.revision) };
  const chunks: Buffer[] = []; let offset = 0;
  do {
    const chunk = await hostOperationRequest(host, MANAGED_MCPS_PREFIX, `${route}/stages/${encodeURIComponent(payload.session)}/chunks?offset=${offset}`, MANAGED_MCP_CONTROL_BYTES, undefined, document); current();
    if (!isManagedPayloadChunk(chunk) || chunk.offset !== offset || chunk.total !== payload.bytes || chunk.digest !== payload.digest) throw new Error('managed_mcps_invalid_response');
    const bytes = Buffer.from(chunk.data, 'base64');
    if (bytes.toString('base64') !== chunk.data || bytes.length !== chunk.next - offset || chunk.next < payload.bytes && chunk.next <= offset) throw new Error('managed_mcps_invalid_response');
    chunks.push(bytes); offset = chunk.next;
  } while (offset < payload.bytes);
  const bytes = Buffer.concat(chunks, payload.bytes);
  if (createHash('sha256').update(bytes).digest('hex') !== payload.digest) throw new Error('managed_mcps_invalid_response');
  const draft = parseManagedMcpDraft(bytes, { builtin: header.part.builtin, preserve: true }); current();
  if (draft.name !== header.part.name || draft.description !== header.part.description) throw new Error('managed_mcps_invalid_response');
  return { ...view, part: { ...header.part, content: draft.content }, readProof: instructionReadProof(lease, document, managedMcpsProofTarget(target), header.revision) };
}
export async function reviewManagedMcps(host: string, change: LocalManagedMcpChange, document: InstructionDocumentScope) {
  if (!isLocalManagedMcpChange(change)) throw new Error('managed_mcps_invalid');
  const lease = instructionTransport(host), { target, revision, readProof, action } = change, route = managedMcpsRoute(target);
  const current = () => { document.current(); if (!satelliteRequestCurrent(lease)) throw new Error('managed_mcps_transport_retired'); };
  const proof = () => {
    current(); if (!timingSafeEqual(Buffer.from(readProof, 'hex'), Buffer.from(instructionReadProof(lease, document, managedMcpsProofTarget(target), revision), 'hex'))) throw new Error('managed_mcps_read_retired');
  };
  proof(); const raw: ManagedMcpChange = { target, revision, action };
  let expected: ReturnType<typeof parseManagedMcpDraft> | undefined;
  if (change.draft) {
    const bytes = encodeManagedMcpDraft(change.draft); expected = parseManagedMcpDraft(bytes); proof();
    const digest = createHash('sha256').update(bytes).digest('hex');
    let stage = await hostOperationRequest(host, MANAGED_MCPS_PREFIX, route + '/stages', MANAGED_MCP_CONTROL_BYTES, { revision, bytes: bytes.length, digest }, document); proof();
    if (!isManagedPayloadDescriptor(stage) || stage.mode !== 'write' || stage.state !== 'receiving' || stage.offset !== 0 || stage.bytes !== bytes.length || stage.digest !== digest) throw new Error('managed_mcps_invalid_response');
    const session = stage.session;
    for (let offset = 0; offset < bytes.length; offset += MANAGED_PAYLOAD_LIMITS.chunkBytes) {
      const next = Math.min(bytes.length, offset + MANAGED_PAYLOAD_LIMITS.chunkBytes);
      stage = await hostOperationRequest(host, MANAGED_MCPS_PREFIX, `${route}/stages/${encodeURIComponent(session)}/chunks`, MANAGED_MCP_CONTROL_BYTES, { offset, data: bytes.subarray(offset, next).toString('base64') }, document); proof();
      if (!isManagedPayloadDescriptor(stage) || stage.session !== session || stage.state !== 'receiving' || stage.mode !== 'write' || stage.bytes !== bytes.length || stage.offset !== next || stage.digest !== digest) throw new Error('managed_mcps_invalid_response');
    }
    stage = await hostOperationRequest(host, MANAGED_MCPS_PREFIX, `${route}/stages/${encodeURIComponent(session)}/seal`, MANAGED_MCP_CONTROL_BYTES, {}, document); proof();
    if (!isManagedPayloadDescriptor(stage) || stage.session !== session || stage.mode !== 'write' || stage.state !== 'sealed' || stage.bytes !== bytes.length || stage.offset !== bytes.length || stage.digest !== digest) throw new Error('managed_mcps_invalid_response');
    raw.stage = { session, digest };
  }
  const { target: _target, ...body } = raw;
  const result = await reviewHostOperation(host, MANAGED_MCPS_PREFIX, route + '/reviews', target, body, MANAGED_MCP_CONTROL_BYTES,
    (v): v is { operation: string; admission: string } => isManagedMcpAdmission(v, raw) && (!expected || v.summary.name === expected.name
      && v.summary.description === expected.description && v.summary.serverKey === expected.content.serverKey && v.summary.transport === expected.content.transport && v.summary.payloadHash === canonicalHash(expected.content)), { document, readProof, target: managedMcpsProofTarget(target), revision });
  if (!isManagedMcpAdmission(result, raw)) throw new Error('managed_mcps_invalid_response');
  return result;
}
export async function submitManagedMcps(host: string, target: ManagedPartTarget, commit: { operation: string; admission: string }, document: InstructionDocumentScope) {
  const result = await submitHostOperation(host, MANAGED_MCPS_PREFIX, 'managed-mcps/operations', target, sameManagedPartTarget, commit, document);
  if (!isManagedMcpReceipt(result, target, commit.operation)) throw new Error('managed_mcps_invalid_response'); return result;
}
export async function requestManagedMcpsOutcome(host: string, target: ManagedPartTarget, operation: string, document: InstructionDocumentScope) {
  const lease = hostOperationLeases.get(operation);
  if (!lease || lease.prefix !== MANAGED_MCPS_PREFIX || lease.host !== host.toLowerCase() || !lease.instructions || !lease.used
    || lease.instructions.document !== document.nonce || !instructionDocumentCurrent(document) || !lease.current() || lease.instructions.statusExpires <= performance.now()
    || !sameManagedPartTarget(lease.subject as ManagedPartTarget, target)) throw new Error('managed_mcps_transport_retired');
  const result = await hostOperationRequest(host, MANAGED_MCPS_PREFIX, `managed-mcps/operations/${encodeURIComponent(operation)}`, HOST_OPERATION_LIMITS.responseBytes, undefined, document);
  if (!lease.current() || !isManagedMcpReceipt(result, target, operation)) throw new Error('managed_mcps_invalid_response'); return result;
}

export async function requestAgentProviderSkillsInventory(host: string, target: AgentProviderSkillsAgent, document: InstructionDocumentScope) {
  if (!isAgentProviderSkillsAgent(target)) throw new Error('agent_provider_skills_invalid');
  const lease = instructionTransport(host); document.current();
  const result = await hostOperationRequest(host, AGENT_PROVIDER_SKILLS_ERROR_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/skills`, AGENT_PROVIDER_SKILLS_LIMITS.encodedBytes, undefined, document);
  if (!satelliteRequestCurrent(lease) || !isAgentProviderSkillsInventory(result, target)) throw new Error('agent_provider_skills_invalid_response');
  return result;
}

export async function requestAgentProviderSkills(host: string, target: AgentProviderSkillsTarget, document: InstructionDocumentScope): Promise<LocalAgentProviderSkillsView> {
  if (!isAgentProviderSkillsTarget(target)) throw new Error('agent_provider_skills_invalid');
  const lease = instructionTransport(host); document.current();
  const result = await hostOperationRequest(host, AGENT_PROVIDER_SKILLS_ERROR_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/skills/${encodeURIComponent(target.name)}`, AGENT_PROVIDER_SKILLS_LIMITS.encodedBytes, undefined, document);
  if (!isAgentProviderSkillsView(result, target)) throw new Error('agent_provider_skills_invalid_response');
  return { ...result, readProof: instructionReadProof(lease, document, target, result.revision) };
}
export async function reviewAgentProviderSkills(host: string, change: LocalAgentProviderSkillsChange, document: InstructionDocumentScope) {
  const { readProof, ...raw } = change;
  if (!isAgentProviderSkillsChange(raw) || typeof readProof !== 'string') throw new Error('agent_provider_skills_invalid');
  const { target, ...body } = raw;
  const result = await reviewHostOperation(host, AGENT_PROVIDER_SKILLS_ERROR_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/skills/${encodeURIComponent(target.name)}/reviews`, target, body,
    AGENT_PROVIDER_SKILLS_LIMITS.encodedBytes, (v): v is { operation: string; admission: string } => isAgentProviderSkillsAdmission(v, raw),
    { document, readProof, target, revision: raw.revision });
  if (!isAgentProviderSkillsAdmission(result, raw)) throw new Error('agent_provider_skills_invalid_response');
  return result;
}
export async function submitAgentProviderSkills(host: string, target: AgentProviderSkillsTarget, commit: { operation: string; admission: string }, document: InstructionDocumentScope) {
  const result = await submitHostOperation(host, AGENT_PROVIDER_SKILLS_ERROR_PREFIX, 'agent-provider-skills/operations', target, sameAgentProviderSkillsTarget, commit, document);
  if (!isAgentProviderSkillsReceipt(result, target, commit.operation)) throw new Error('agent_provider_skills_invalid_response');
  return result;
}
export async function requestAgentProviderSkillsOutcome(host: string, target: AgentProviderSkillsTarget, operation: string, document: InstructionDocumentScope) {
  const lease = hostOperationLeases.get(operation);
  if (!lease || lease.prefix !== AGENT_PROVIDER_SKILLS_ERROR_PREFIX || lease.host !== host.toLowerCase() || !lease.instructions || !lease.used
    || lease.instructions.document !== document.nonce || !instructionDocumentCurrent(document) || !lease.current() || lease.instructions.statusExpires <= performance.now()
    || !sameAgentProviderSkillsTarget(lease.subject as AgentProviderSkillsTarget, target)) throw new Error('agent_provider_skills_transport_retired');
  const result = await hostOperationRequest(host, AGENT_PROVIDER_SKILLS_ERROR_PREFIX, `agent-provider-skills/operations/${encodeURIComponent(operation)}`, HOST_OPERATION_LIMITS.responseBytes, undefined, document);
  if (!lease.current() || !isAgentProviderSkillsReceipt(result, target, operation)) throw new Error('agent_provider_skills_invalid_response');
  return result;
}

export async function requestAgentProviderMcp(host: string, target: AgentProviderMcpTarget, document: InstructionDocumentScope): Promise<LocalAgentProviderMcpView> {
  if (!isAgentProviderMcpTarget(target)) throw new Error('agent_provider_mcp_invalid');
  const lease = instructionTransport(host); document.current();
  const result = await hostOperationRequest(host, AGENT_PROVIDER_MCP_ERROR_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/mcp-config`, AGENT_PROVIDER_MCP_LIMITS.encodedBytes, undefined, document);
  if (!isAgentProviderMcpView(result, target)) throw new Error('agent_provider_mcp_invalid_response');
  return { ...result, readProof: instructionReadProof(lease, document, target, result.revision) };
}
export async function reviewAgentProviderMcp(host: string, change: LocalAgentProviderMcpChange, document: InstructionDocumentScope) {
  if (!change || typeof change !== 'object' || Array.isArray(change)) throw new Error('agent_provider_mcp_invalid');
  const { readProof, ...raw } = change;
  if (!isAgentProviderMcpChangeShape(raw) || typeof readProof !== 'string') throw new Error('agent_provider_mcp_invalid');
  const { target, ...body } = raw;
  if (!providerMcpMessageFits(body)) throw new Error('agent_provider_mcp_too_large');
  if (!isAgentProviderMcpChange(raw)) throw new Error('agent_provider_mcp_invalid');
  const result = await reviewHostOperation(host, AGENT_PROVIDER_MCP_ERROR_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/mcp-config/reviews`, target, body,
    AGENT_PROVIDER_MCP_LIMITS.encodedBytes, (v): v is { operation: string; admission: string } => isAgentProviderMcpAdmission(v, raw),
    { document, readProof, target, revision: raw.revision });
  if (!isAgentProviderMcpAdmission(result, raw)) throw new Error('agent_provider_mcp_invalid_response');
  return result;
}
export async function submitAgentProviderMcp(host: string, target: AgentProviderMcpTarget, commit: { operation: string; admission: string }, document: InstructionDocumentScope) {
  const result = await submitHostOperation(host, AGENT_PROVIDER_MCP_ERROR_PREFIX, 'agent-provider-mcp/operations', target, sameAgentProviderMcpTarget, commit, document);
  if (!isAgentProviderMcpReceipt(result, target, commit.operation)) throw new Error('agent_provider_mcp_invalid_response');
  return result;
}
export async function requestAgentProviderMcpOutcome(host: string, target: AgentProviderMcpTarget, operation: string, document: InstructionDocumentScope) {
  const lease = hostOperationLeases.get(operation);
  if (!lease || lease.prefix !== AGENT_PROVIDER_MCP_ERROR_PREFIX || lease.host !== host.toLowerCase() || !lease.instructions || !lease.used
    || lease.instructions.document !== document.nonce || !instructionDocumentCurrent(document) || !lease.current() || lease.instructions.statusExpires <= performance.now()
    || !sameAgentProviderMcpTarget(lease.subject as AgentProviderMcpTarget, target)) throw new Error('agent_provider_mcp_transport_retired');
  const result = await hostOperationRequest(host, AGENT_PROVIDER_MCP_ERROR_PREFIX, `agent-provider-mcp/operations/${encodeURIComponent(operation)}`, HOST_OPERATION_LIMITS.responseBytes, undefined, document);
  if (!lease.current() || !isAgentProviderMcpReceipt(result, target, operation)) throw new Error('agent_provider_mcp_invalid_response');
  return result;
}

export async function requestAgentPermissions(host: string, target: AgentPermissionsTarget, document: InstructionDocumentScope): Promise<LocalAgentPermissionsView> {
  if (!isAgentPermissionsTarget(target)) throw new Error('agent_permissions_invalid');
  const lease = instructionTransport(host); document.current();
  const result = await hostOperationRequest(host, AGENT_PERMISSIONS_ERROR_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/permission-rules`, AGENT_PERMISSIONS_LIMITS.encodedBytes, undefined, document);
  if (!isAgentPermissionsView(result, target)) throw new Error('agent_permissions_invalid_response');
  return { ...result, readProof: instructionReadProof(lease, document, target, result.revision) };
}
export async function reviewAgentPermissions(host: string, change: LocalAgentPermissionsChange, document: InstructionDocumentScope) {
  if (!change || typeof change !== 'object' || Array.isArray(change)) throw new Error('agent_permissions_invalid');
  const { readProof, ...raw } = change;
  if (!isAgentPermissionsChangeShape(raw) || typeof readProof !== 'string') throw new Error('agent_permissions_invalid');
  const { target, ...body } = raw;
  if (!permissionsMessageFits(body)) throw new Error('agent_permissions_too_large');
  if (!isAgentPermissionsChange(raw)) throw new Error('agent_permissions_invalid');
  const result = await reviewHostOperation(host, AGENT_PERMISSIONS_ERROR_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/permission-rules/reviews`, target, body,
    AGENT_PERMISSIONS_LIMITS.encodedBytes, (v): v is { operation: string; admission: string } => isAgentPermissionsAdmission(v, raw),
    { document, readProof, target, revision: raw.revision });
  if (!isAgentPermissionsAdmission(result, raw)) throw new Error('agent_permissions_invalid_response');
  return result;
}
export async function submitAgentPermissions(host: string, target: AgentPermissionsTarget, commit: { operation: string; admission: string }, document: InstructionDocumentScope) {
  const result = await submitHostOperation(host, AGENT_PERMISSIONS_ERROR_PREFIX, 'agent-permissions/operations', target, sameAgentPermissionsTarget, commit, document);
  if (!isAgentPermissionsReceipt(result, target, commit.operation)) throw new Error('agent_permissions_invalid_response');
  return result;
}
export async function requestAgentPermissionsOutcome(host: string, target: AgentPermissionsTarget, operation: string, document: InstructionDocumentScope) {
  const lease = hostOperationLeases.get(operation);
  if (!lease || lease.prefix !== AGENT_PERMISSIONS_ERROR_PREFIX || lease.host !== host.toLowerCase() || !lease.instructions || !lease.used
    || lease.instructions.document !== document.nonce || !instructionDocumentCurrent(document) || !lease.current() || lease.instructions.statusExpires <= performance.now()
    || !sameAgentPermissionsTarget(lease.subject as AgentPermissionsTarget, target)) throw new Error('agent_permissions_transport_retired');
  const result = await hostOperationRequest(host, AGENT_PERMISSIONS_ERROR_PREFIX, `agent-permissions/operations/${encodeURIComponent(operation)}`, HOST_OPERATION_LIMITS.responseBytes, undefined, document);
  if (!lease.current() || !isAgentPermissionsReceipt(result, target, operation)) throw new Error('agent_permissions_invalid_response');
  return result;
}

export async function requestCheckpoint(host: string, target: CheckpointTarget) {
  const result = await hostOperationRequest(host, CHECKPOINT_ERROR_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/checkpoints`, CHECKPOINT_LIMITS.responseBytes);
  if (!isCheckpointView(result, target)) throw new Error(`${CHECKPOINT_ERROR_PREFIX}_invalid_response`);
  return result;
}
export async function reviewCheckpoint(host: string, change: CheckpointChange) {
  const { target, ...body } = change;
  const result = await reviewHostOperation(host, CHECKPOINT_ERROR_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/checkpoints/reviews`, target, body,
    CHECKPOINT_LIMITS.responseBytes, (v): v is { operation: string; admission: string } => isCheckpointAdmission(v, change));
  if (!isCheckpointAdmission(result, change)) throw new Error(`${CHECKPOINT_ERROR_PREFIX}_invalid_response`);
  return result;
}
export async function submitCheckpoint(host: string, target: CheckpointTarget, commit: { operation: string; admission: string }) {
  const result = await submitHostOperation(host, CHECKPOINT_ERROR_PREFIX, 'checkpoint/operations', target, sameCheckpointTarget, commit);
  if (!isCheckpointReceipt(result, target, commit.operation)) throw new Error(`${CHECKPOINT_ERROR_PREFIX}_invalid_response`);
  return result;
}
export async function requestCheckpointOutcome(host: string, target: CheckpointTarget, operation: string) {
  const result = await hostOperationRequest(host, CHECKPOINT_ERROR_PREFIX, `checkpoint/operations/${encodeURIComponent(operation)}`, CHECKPOINT_LIMITS.responseBytes);
  if (!isCheckpointReceipt(result, target, operation)) throw new Error(`${CHECKPOINT_ERROR_PREFIX}_invalid_response`);
  return result;
}

export async function requestAgentIcon(host: string, target: AgentIconTarget) {
  const result = await hostOperationRequest(host, AGENT_ICON_ERROR_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/icon`, HOST_OPERATION_LIMITS.responseBytes);
  if (!isAgentIconView(result, target)) throw new Error(`${AGENT_ICON_ERROR_PREFIX}_invalid_response`);
  return result;
}
export async function reviewAgentIcon(host: string, change: AgentIconChange) {
  const { target, ...body } = change;
  const result = await reviewHostOperation(host, AGENT_ICON_ERROR_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/icon/reviews`,
    target, body, HOST_OPERATION_LIMITS.responseBytes, (v): v is { operation: string; admission: string } => isAgentIconAdmission(v, change));
  if (!isAgentIconAdmission(result, change)) throw new Error(`${AGENT_ICON_ERROR_PREFIX}_invalid_response`);
  if (change.action === 'set') {
    // The host must describe the bytes this controller sent, not another image.
    const bytes = Buffer.from(change.image.slice(change.image.indexOf(',') + 1), 'base64');
    if (result.summary.bytes !== bytes.length || result.summary.digest !== createHash('sha256').update(bytes).digest('hex')) {
      hostOperationLeases.delete(result.operation);
      throw new Error(`${AGENT_ICON_ERROR_PREFIX}_invalid_response`);
    }
  }
  return result;
}
export async function submitAgentIcon(host: string, target: AgentIconTarget, commit: { operation: string; admission: string }) {
  const result = await submitHostOperation(host, AGENT_ICON_ERROR_PREFIX, 'agent-icon/operations', target, sameAgentIconTarget, commit);
  if (!isAgentIconReceipt(result, target, commit.operation)) throw new Error(`${AGENT_ICON_ERROR_PREFIX}_invalid_response`);
  return result;
}
export async function requestAgentIconOutcome(host: string, target: AgentIconTarget, operation: string) {
  const result = await hostOperationRequest(host, AGENT_ICON_ERROR_PREFIX, `agent-icon/operations/${encodeURIComponent(operation)}`, HOST_OPERATION_LIMITS.responseBytes);
  if (!isAgentIconReceipt(result, target, operation)) throw new Error(`${AGENT_ICON_ERROR_PREFIX}_invalid_response`);
  return result;
}

export async function requestFolderSettings(host: string) {
  const result = await hostOperationRequest(host, FOLDER_SETTING_ERROR_PREFIX, 'folder-settings', FOLDER_SETTING_LIMITS.responseBytes);
  if (!isFolderSettingsView(result)) throw new Error(`${FOLDER_SETTING_ERROR_PREFIX}_invalid_response`);
  return result;
}
export async function reviewFolderSetting(host: string, change: FolderSettingChange) {
  const result = await reviewHostOperation(host, FOLDER_SETTING_ERROR_PREFIX, 'folder-settings/reviews', change.target, change,
    HOST_OPERATION_LIMITS.responseBytes, (v): v is { operation: string; admission: string } => isFolderSettingAdmission(v, change));
  if (!isFolderSettingAdmission(result, change)) throw new Error(`${FOLDER_SETTING_ERROR_PREFIX}_invalid_response`);
  return result;
}
export async function submitFolderSetting(host: string, target: FolderSettingTarget, commit: { operation: string; admission: string }) {
  const result = await submitHostOperation(host, FOLDER_SETTING_ERROR_PREFIX, 'folder-settings/operations', target, sameFolderSettingTarget, commit);
  if (!isFolderSettingReceipt(result, target, commit.operation)) throw new Error(`${FOLDER_SETTING_ERROR_PREFIX}_invalid_response`);
  return result;
}
export async function requestFolderSettingOutcome(host: string, target: FolderSettingTarget, operation: string) {
  const result = await hostOperationRequest(host, FOLDER_SETTING_ERROR_PREFIX, `folder-settings/operations/${encodeURIComponent(operation)}`, HOST_OPERATION_LIMITS.responseBytes);
  if (!isFolderSettingReceipt(result, target, operation)) throw new Error(`${FOLDER_SETTING_ERROR_PREFIX}_invalid_response`);
  return result;
}
/** Main-owned capability for fixed scoped operations. Never expose its token through IPC or snapshots. */
export function captureAnnexStreamScope(host: string): { token: string; via: 'direct' | 'reverse'; current(): boolean; onRetired(listener: () => void): () => void } {
  const fingerprint = host.toLowerCase(), satellite = satelliteFor(fingerprint), stream = satellite?.stream;
  const token = stream && privateStreamScopes.get(stream);
  if (!satellite || !stream || !token || !satelliteStreamCurrent(satellite, stream) || !snapshotAdmissionCurrent(satellite)) throw new Error('annex_stream_scope_unavailable');
  const lease: SatelliteRequestLease = { fingerprint, via: stream.via, trust: controllerReadTrust(fingerprint), satellite,
    connectionEpoch: connectionEpochs.get(satellite.id) ?? 0, linkEpoch: annexControl.getAcceptedLinkEpoch(fingerprint), controller: new AbortController() };
  const current = () => satelliteRequestCurrent(lease) && satelliteStreamCurrent(satellite, stream) && satellite.stream === stream && privateStreamScopes.get(stream) === token;
  return { token, via: stream.via, current, onRetired(listener) {
    if (!current()) throw new Error('annex_stream_scope_unavailable');
    let fired = false; const retire = () => { if (!fired) { fired = true; listener(); } };
    let listeners = privateScopeRetireListeners.get(stream); if (!listeners) { listeners = new Set(); privateScopeRetireListeners.set(stream, listeners); }
    listeners.add(retire);
    const off = onDevicePresenceChanged(() => { if (!current()) retire(); });
    return () => { off(); listeners!.delete(retire); };
  } };

}


const terminalDropClient = new TerminalDropClient({
  capture: captureAnnexStreamScope,
  async request(host, method, route, body, signal) {
    const response = await requestSatelliteRaw(host, { method, path: route, signal, timeoutMs: 30_000, maxResponseBytes: 16 * 1024,
      ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
    if (response.status !== 200) {
      let code = response.status === 404 ? 'terminal_drop_not_supported_or_outcome_unknown' : 'terminal_drop_request_refused';
      try {
        const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.body));
        if (raw && typeof raw === 'object' && 'error' in raw && typeof raw.error === 'string' && /^terminal_drop_[a-z_]{1,80}$/.test(raw.error)) code = raw.error;
      } catch { /* Arbitrary remote error bodies never cross into the renderer. */ }
      throw new Error(code);
    }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.body)); }
    catch { throw new Error('terminal_drop_invalid_response'); }
  },
}, annexControl.SEEN_TTL_MS);
export function captureTerminalDrop(window: number, host: string, terminal: string) { return terminalDropClient.capture(window, host, terminal); }
export function beginTerminalDrop(window: number, host: string, terminal: string, intent: LocalTerminalDropIntent, manifest: TerminalDropManifest) {
  return terminalDropClient.begin(window, host, terminal, intent, manifest);
}
export function appendTerminalDrop(window: number, host: string, admission: LocalTerminalDropOperation, index: number, offset: number, data: string) {
  return terminalDropClient.chunk(window, host, admission, index, offset, data);
}
export function commitTerminalDrop(window: number, host: string, admission: LocalTerminalDropOperation) { return terminalDropClient.commit(window, host, admission); }
export function terminalDropStatus(window: number, host: string, operation: string) { return terminalDropClient.status(window, host, operation); }
export function retireTerminalDropWindow(window: number) { terminalDropClient.retireWindow(window); }

const remoteFileWatchClient = new RemoteFileWatchClient({ capture: captureAnnexStreamScope,
  async request(host, method, route, body, headers, signal, via) {
    const response = await requestSatelliteRaw(host, { method, path: route, signal, privateWatchVia: via, timeoutMs: 30_000, maxResponseBytes: 256 * 1024,
      headers: { ...headers, ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });
    return readWatchResponse(method, response.status, response.body);
  },
});
export function startRemoteFileWatch(window: number, host: string, watch: string, intent: unknown, send: (update: RemoteFileWatchUpdate) => void, current: () => boolean) {
  return remoteFileWatchClient.start(window, host, watch, intent, send, current);
}
export function stopRemoteFileWatch(window: number, watch: string) { remoteFileWatchClient.stop(window, watch); }
export function retireRemoteFileWatchWindow(window: number) { remoteFileWatchClient.retireWindow(window); }

/** Main-private original selected-host capture for L. No private pairing value is projected into IPC or a request. */
export function captureDeletePatchControllerClient(host: string, humanCurrent: () => void) {
  humanCurrent();
  const satellite = satelliteFor(host), transportCurrent = satellite && captureDetailsRead(satellite);
  const fingerprint = satellite?.fingerprint, peer = fingerprint && annexPeers.getPeer(fingerprint);
  if (!satellite || !transportCurrent || !fingerprint || !peer) throw new Error('delete_patch_original_host_retired');
  const pairing = savedPairingIncarnation(peer) ?? peer;
  const current = () => {
    try {
      humanCurrent(); const now = annexPeers.getPeer(fingerprint);
      return transportCurrent() && !!now && (savedPairingIncarnation(now) ?? now) === pairing;
    } catch { return false; } // telemetry-exempt: unavailable private trust/window evidence is a closed authority, not a diagnostic reply.
  };
  if (!current()) throw new Error('delete_patch_original_host_retired');
  return { host: fingerprint, pairing, client: new RemoteDeletePatchClient({ current,
    request: (method, path, body, headers, artifactMaxResponseBytes) => requestSatelliteRaw(fingerprint, { method, path, timeoutMs: 15_000, maxResponseBytes: method === 'GET' && /^\/api\/v1\/delete-patch-artifacts\/[0-9a-f-]{36}\?offset=\d+&length=\d+$/.test(path)
      && Number.isSafeInteger(artifactMaxResponseBytes) && artifactMaxResponseBytes! > 0
      ? Math.min(artifactMaxResponseBytes!, 4 * Math.ceil(DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES / 3) + 4096) : DELETE_PATCH_RESPONSE_BYTES,
      headers: { ...headers, ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }),
    }),
  }) };
}

/** Human artifact actions retain their original document, paired host and transport through each await. */
export function captureHandoffArtifactTransport(host: string, humanCurrent: () => void, signal?: AbortSignal) {
  humanCurrent();
  const satellite = satelliteFor(host), transportCurrent = satellite && captureDetailsRead(satellite);
  const fingerprint = satellite?.fingerprint, peer = fingerprint && annexPeers.getPeer(fingerprint);
  const identity = annexIdentity.getIdentity()?.fingerprint;
  if (!satellite || !transportCurrent || !fingerprint || !peer || !identity) throw new HandoffArtifactError('transport_retired');
  const pairing = savedPairingIncarnation(peer) ?? peer;
  const current = () => {
    try { humanCurrent(); } catch { throw new HandoffArtifactError('transport_retired'); }
    if (signal?.aborted) throw new HandoffArtifactError('cancelled');
    const now = annexPeers.getPeer(fingerprint), settings = annexSettings.getSettings();
    if (!transportCurrent() || !settings.enableClient || !annexSettings.networkEnabled(settings)
      || annexIdentity.getIdentity()?.fingerprint !== identity || !now || now.role !== 'member' || now.kind !== 'desktop' || now.networkPending
      || (savedPairingIncarnation(now) ?? now) !== pairing) throw new HandoffArtifactError('transport_retired');
  };
  current();
  return { machine: fingerprint, current, async post(route: string, body: Record<string, unknown>, requestSignal?: AbortSignal) {
    if (route !== HANDOFF_ARTIFACT_ROUTES.offers && route !== HANDOFF_ARTIFACT_ROUTES.transfer) throw new HandoffArtifactError('invalid');
    current(); const encoded = JSON.stringify(body);
    if (Buffer.byteLength(encoded) > HANDOFF_ARTIFACT_LIMITS.bodyBytes) throw new HandoffArtifactError('bounds_exceeded');
    try {
      const reply = await requestSatelliteRaw(fingerprint, { method: 'POST', path: route, body: encoded,
        headers: { 'content-type': 'application/json' }, signal: requestSignal ? AbortSignal.any([...(signal ? [signal] : []), requestSignal]) : signal, timeoutMs: 120_000, maxResponseBytes: HANDOFF_ARTIFACT_LIMITS.bodyBytes });
      current();
      let parsed: unknown;
      try { parsed = JSON.parse(reply.body.toString('utf8')); } catch { throw new HandoffArtifactError('refused'); }
      current(); return { status: reply.status, body: parsed };
    } catch (error) {
      const failure = error instanceof HandoffArtifactError ? error : new HandoffArtifactError('interrupted');
      failure.indeterminate = error instanceof annexControl.ControlRequestError ? error.indeterminate : true;
      throw failure; // bounded code only; native TLS errors and peer reply content never become UI/log text
    }
  } };
}


/** Strict passive metadata on the selected host; no review or mutation contract. */
export async function requestAgentLaunchCatalog(host: string, target: AgentLaunchCatalogTarget, document: InstructionDocumentScope) {
  if (!isAgentLaunchCatalogTarget(target)) throw new Error('agent_launch_catalog_invalid');
  const lease = instructionTransport(host); document.current();
  const result = await hostOperationRequest(host, LAUNCH_CATALOG_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/launch-catalog`, LAUNCH_CATALOG_LIMITS.encodedBytes, undefined, document);
  document.current();
  if (!satelliteRequestCurrent(lease) || !isAgentLaunchCatalogView(result, target)) throw new Error('agent_launch_catalog_invalid_response');
  return result;
}
