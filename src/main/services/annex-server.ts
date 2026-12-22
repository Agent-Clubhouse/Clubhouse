import { deriveOperationRouteRows, deriveOperationCurrent, operationControllerRefused, operationRequestMaxBytes, operationRefusalStatus } from '../../shared/annex-operation-binding';
import type { AnnexOperationDefinition } from '../../shared/annex-operations-contract';
import { PluginHookRemote } from './managed-agents/plugin-hook-remote';
import { isRemoteHookRequest, HOOK_REMOTE_LIMITS } from '../../shared/remote-managed-hooks';
import { providerSessionHistory } from '../../shared/providers/descriptors';
import { readMobileChatStat } from './annex-chat-stat';
import { ANNEX_CHAT_PARITY_LIMITS, createDefaultAnnexChatParityHost, validateChatParityAgentId, type ChatParityReply } from './annex-chat-parity';
import { ChatFileAccessError, MAX_STAT_PATHS } from './agent-runtime/chat-files';
import { ManagedPayloadStaging } from './managed-payload-staging';
import { createAnnexManagedMcps } from './annex-managed-mcps-host';
import { dispatchManagedMcpStagingRoute, type ManagedMcpStageAction } from './annex-managed-mcps-staging-routes';
import { readRunTranscriptBody, RunTranscriptQueryError, RunTranscriptRefusedError, RunTranscriptTooLargeError } from './annex-run-transcript';
import { createDefaultAnnexAgentParityHost, type AgentParityReply } from './annex-agent-parity';
import { createDefaultAnnexAgentReadsParityHost, type AgentReadsParityReply } from './annex-agent-reads-parity';
import { createDefaultAnnexProjectParityHost, PROJECT_PARITY_WRITE_MAX_BYTES } from './annex-project-parity';
import { createDefaultAnnexAppParityHost, type AppParityReply } from './annex-app-parity';
import { createDefaultAnnexSettingsParityHost } from './annex-settings-parity';
import {
  createDefaultAnnexTelemetryParityHost,
  TELEMETRY_PARITY_SAVE_AZURE_MAX_BYTES,
  TELEMETRY_PARITY_SAVE_OTLP_MAX_BYTES,
  TELEMETRY_PARITY_WRITE_MAX_BYTES,
  type TelemetryParityReply,
} from './annex-telemetry-parity';
import { createDefaultAnnexDispatcherParityHost, type DispatcherParityReply } from './annex-dispatcher-parity';
import { createDefaultAnnexLegacyDefaultsHost, type LegacyDefaultsReply } from './annex-legacy-defaults';
import { createDefaultAnnexConnectionsParityHost, type ConnectionsParityReply } from './annex-connections-parity';
import { isRunTranscriptAgentId } from '../../shared/remote-run-transcript';
import {
  DurableConfigRouteError,
  readDurableConfigForRemote,
  updateDurableConfigForRemote,
} from './annex-durable-config';
import {
  AgentConfigParityError,
  deleteSkillForRemote,
  readMcpServersForRemote,
  readProjectConfigBreakdownForRemote,
  removePluginInjectionItemForRemote,
} from './annex-agent-config-parity';
import {
  PluginAgentConfigError,
  deleteSourceAgentTemplateForRemote,
  deleteSourceSkillForRemote,
  readPluginManagedPartsForRemote,
  setPluginManagedPartsForRemote,
  updatePluginAgentDefaultsForRemote,
  writeSourceAgentTemplateForRemote,
  writeSourceSkillForRemote,
} from './annex-plugin-agent-config';
import { AGENT_CONFIG_PARITY_LIMITS } from '../../shared/remote-agent-config-parity';
import { PLUGIN_AGENT_CONFIG_LIMITS } from '../../shared/remote-plugin-agent-config';
import { LEGACY_DEFAULTS_PARITY_LIMITS } from '../../shared/remote-legacy-defaults';
import { CONNECTIONS_PARITY_LIMITS } from '../../shared/remote-connections-parity';
import { DISPATCHER_PARITY_LIMITS, isSafeRemoteDispatcherId } from '../../shared/remote-dispatcher-parity';
import { DURABLE_CONFIG_LIMITS, isSafeRemoteConfigId } from '../../shared/remote-durable-config';
import { withSavedAccess } from './free-agent-settings';
import * as agentSettingsService from './agent-settings-service';
import { getProjectConfigBreakdown, removePluginInjectionItem } from './config-provenance-service';
import { MANAGED_MCPS_PREFIX, MANAGED_MCP_CONTROL_BYTES } from '../../shared/remote-managed-mcps';
import { createAnnexManagedTemplates } from './annex-managed-templates-host';
import { MANAGED_TEMPLATES_PREFIX, MANAGED_TEMPLATES_BYTES } from '../../shared/remote-managed-templates';
import { runMobileGroupCreate } from './mobile-group-create';
import { MOBILE_GROUP_CREATE_CAPABILITY } from '../../shared/mobile-group-create';
import { createAnnexGroupDelete } from './annex-group-delete-host';
import { GROUP_DELETE_PREFIX, GROUP_DELETE_LIMITS } from '../../shared/remote-group-delete';
import { createAnnexManagedParts } from './annex-managed-parts-host';
import { createAnnexManagedSkills } from './annex-managed-skills-host';
import { dispatchManagedSkillStagingRoute, type ManagedSkillStageAction } from './annex-managed-skills-staging-routes';
import { MANAGED_SKILLS_PREFIX, MANAGED_SKILL_CONTROL_BYTES } from '../../shared/remote-managed-payloads';
import { MANAGED_PARTS_PREFIX, MANAGED_PARTS_LIMITS } from '../../shared/remote-managed-parts';
import { runMobileHandoff } from './mobile-handoffs';
import { listMobileHandoffs, mobileHandoffTargets } from './mobile-handoff-reads';
import { MOBILE_HANDOFF_CAPABILITY, MOBILE_HANDOFF_COMMANDS } from '../../shared/mobile-handoffs';
import { MOBILE_PAIRED_CONTROLS } from '../../shared/mobile-paired-controls';
import { createAnnexAgentLaunchCatalog } from './annex-agent-launch-catalog-host';
import { LAUNCH_CATALOG_PREFIX, LAUNCH_CATALOG_LIMITS } from '../../shared/remote-agent-launch-catalog';
import { createAnnexCheckpoints } from './annex-checkpoint-host';
import { CHECKPOINT_ERROR_PREFIX, CHECKPOINT_LIMITS } from '../../shared/remote-checkpoint-operation';
import { AgentSessionResumeError, listAgentResumeSessions, resumeSelectedAgentSession, validSelectedSessionId } from './agent-session-resume';
import { summarizeUpdateRecoveryAgents, type UpdateRecovery } from '../../shared/annex-update-recovery';
import { OperationReceipts, operationIntentHash } from './operation-receipts';
import { OPERATION_RECEIPT_FIELD, OPERATION_REFUSAL_HEADER } from '../../shared/operation-receipt';
import type { OperationReply } from '../../shared/operation-receipt';
import { PROJECT_MANAGEMENT_CAPABILITY } from '../../shared/remote-project-management';
import { manageRemoteProject } from './remote-project-management';
import { readAgentRuntimeInfo, switchDurableAgentRuntime, RuntimeSwitchError } from './agent-runtime-switch';
import type { RuntimeMode } from '../../shared/agent-runtime-switch';
import { getProviderRecovery, onProviderRecoveryChanged } from './provider-recovery';
import { peekPeerStoreProblem, flushPeerObservations } from './annex-peer-store';
import { onWindowBroadcast } from '../util/ipc-broadcast';
import { annexMarketplace } from './annex-marketplace-host';
import { MarketplaceRefusal } from './annex-marketplace';
import type { RemoteMarketplaceIntent } from '../../shared/annex-marketplace';
import { withSettingsSurface } from './settings-audit';
import { REMOTE_APP_SETTING_DEFINITIONS } from '../../shared/remote-app-settings';
import { readRemoteAppSettings, patchRemoteAppSettings, remoteAppSettingsReply, remoteAppSettingsFence, RemoteAppSettingsError } from './remote-app-settings';
import { terminalPromptState } from './terminal-prompt-state';
import { APPROVAL_FEATURES, APPROVAL_FEATURES_HEADER, approvalFeatures } from '../../shared/approval-features';
import { SNAPSHOT_VERSIONS, negotiateSnapshotVersion, snapshotVersionsFromQuery, type SnapshotVersions } from '../../shared/annex-snapshot-protocol';
import { AnnexActionsError } from './annex-actions';
import { HumanPairingLifetimes } from './annex-human-pairing';
import { ANNEX_CLIENT_HEADER, ANNEX_SERVER_HEADER, parseAnnexClientHeader, parseAnnexClientInfo, serializeAnnexClientHeader, type AnnexClientInfo } from '../../shared/annex-client-info';
import { localAnnexClientInfo } from './annex-client-info';
import { annexLinkId, annexTransport, observeInboundEventSocket, type AnnexLiveLink } from './annex-link-status';
import { AgentWorkClosedError } from './launch-gate';
import { classifyConnectionError } from '../../shared/annex-problems';
import { isSupportedRemotePtySize } from '../../shared/terminal-geometry';
import { readSelectedDispatcherDetails } from './selected-dispatcher-details';
import { isSelectedDispatcherActionsQuery, isSelectedDispatcherConnectionsQuery } from '../../shared/selected-dispatcher-details';
import { isRemoteDetailsQuery } from '../../shared/remote-details-query';
import { assertManagedProviderPlatform, managedProviderPlatformCapability } from './managed-provider-platform';
import { readRemoteAgentSettings } from './remote-agent-settings';
import { resolveReadOnlyQuickChatTarget } from './read-only-quick-target';
import { readRemoteAgentDetails } from './remote-agent-details';
import { readRemoteAgentChanges } from './remote-agent-changes';
import { isRemoteChangesQuery } from '../../shared/remote-agent-changes';
import { agentDisplayState, onAgentDisplayState } from './agent-display-state';
import { handoffTransferDiagnostic, tagHandoffTransferError } from '../../shared/handoff-transfer-diagnostics';
import { mobileProjectLinks, MOBILE_PROJECT_LINKS_EVENT } from './mobile-project-links';
import { hydrateProjectLinks, projectLinksStore } from './project-links-store';
import { projectLinksCapabilities, receiveProjectLinks } from './project-links-network';
import { linkedProjectStateCapabilities, receiveLinkedProjectState } from './linked-project-state-network';
import { captureFederationControllerReplicaCurrent, federationControllerCapabilities, receiveFederationController, validateFederationControllerCapabilities } from './dispatcher-federation-network';
import { CONNECTION_DIRECTIONS_PAUSED, connectionDirectionsCapabilities, validateConnectionDirectionsCapabilities } from './connection-directions-network';
import { isLinkedProject } from './linked-project-state-service';
import { HandoffTransferBusy } from '../../shared/handoff-transfer';
import { hasSessionCaptureFailure } from './session-capture-barrier';
import { legacyDefaultsNotCopied } from './legacy-defaults';
import { accessLevelsFor, isAccessLevel, legacyFreeAgentMode } from '../../shared/agent-access';
import { agentAccess, getDefaultAccess, quickAgentAccess } from './free-agent-settings';
import { waitForAgentStopped } from './agent-system';
import { captureRemoteSessionHistoryBinding } from './remote-session-history-binding';
import { previewAgentProvider, changeAgentProvider, persistGuidedSessionCapture, providerNextWake, verifyProviderStartPreview } from './agent-provider-control';
import { providerStartReceipt } from './provider-start-receipt';
import { withAgentTransition } from './agent-transition';
import * as http from 'http';
import * as https from 'https';
import * as tls from 'tls';
import { EventEmitter } from 'events';
import { Readable } from 'stream';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createPublicKey, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import * as annexTls from './annex-tls';
import { MOBILE_COMMAND_TYPES, MOBILE_GRANT_ANSWERS, type AnnexAgentUpdate, type MobileCommand, type MobileGrantRequest, type MobileResponse } from '../../shared/mobile-control';
import { applyProjectStateChange, getProjectState, isProjectStateReady, onProjectStateChange } from './project-state-store';
import { isProjectIdle } from '../../shared/project-state';
import { applyFinishedQuickAgentChange, getFinishedQuickAgents, isFinishedQuickAgentsReady, onFinishedQuickAgentsChange } from './finished-quick-agents-store';
import type { CompletedQuickAgent, HelperDeleteChoice, Project } from '../../shared/types';
import { HelperSettingsError } from './annex-helper-settings';
import { ANNEX_FRAME_MAX_BYTES, MOBILE_WS_FRAME_MAX_BYTES, SNAPSHOT_FRAME_MAX_BYTES, SNAPSHOT_ICONS_MAX_BYTES } from '../../shared/icon-limits';
import { onAppEvent } from './app-event-bus';
import { REMOTE_AGENT_OBSERVATION_VERSION, parseRemoteAgentState, type RemoteAgentState } from './remote-agent-event-feed';
import { summarizePendingQuestions, summarizePendingPermissions } from './agent-runtime/pending-interaction-summary';
import { MobileCommandService, MobileControlError, chatControls, chatControlsOf, executeChatCommand, pendingInteractions, MOBILE_COMMAND_MAX_ENTRIES, MOBILE_COMMAND_TTL_MS } from './mobile-control';
import { FULL_EVENT_MAX_BYTES, findFullEvent, forgetReviewedBy, fullEventDigest, queuedPermissionReview, rememberReviewed, wasReviewed } from './annex-full-events';
import { isRevertRunning } from './agent-runtime/checkpoint-tracker';
import { readChatTranscriptPage, readChatTranscriptEvent, listChatSessions } from './agent-runtime/chat-transcript';
import { chatSessionFold, pendingOf, readRuntimeSessionFold, type PendingFold } from '../../shared/chat/session-folds';
import { isGraduatedFeatureOn } from './experimental-settings';
import { RICH_CHAT_CONTENT_FLAG } from '../../shared/chat';
import { readMobileChatContent } from './annex-chat-content';
import { ZipPreviewError, ZipPreviewBusyError } from './zip-preview';
import { ZIP_LISTING_CAPS, RECEIVED_ARTIFACT_PREVIEW_LIMITS, RECEIVED_ARTIFACT_PREVIEW_ROUTES } from '../../shared/received-artifact-previews';
import { ArtifactPreviewNotReadyError } from './artifact-preview-content';
import { readSentFile } from './agent-runtime/chat-sent-files';
import { FILE_ATTACHMENTS_CAPABILITY } from '../../shared/chat';
import { MOBILE_LINK_MAX_ENTRIES, MobileLinkQueryError, readMobileChatLink } from './annex-chat-links';
import { agentFolders } from './agent-runtime/chat-files';
import { buildAgentDetails, buildAgentSettings, buildAgentSettingsOptions, buildCreateOptions, createMobileAgent, mobileOrchestration, updateMobileAgent, updateMobileDispatcher } from './mobile-agents';
import { mobileExecutionPolicies, namesExecutionPolicy } from './mobile-execution-policy';
import {
  DISPATCHER_CHANGED_EVENT, DISPATCHER_PRESENCE_EVENT, DISPATCHER_PROJECT_ID, activeDispatcher, assertDispatcherCommand, dispatcherCapability, dispatcherChange, dispatcherFolderProject, dispatcherProject,
  dispatcherOffFields, dispatcherRecord, dispatcherShellProject, dispatcherSnapshotFlags, isDisabledDispatcherId, isDispatcherChatLockedByVoice, isDispatcherProjectId,
  phoneChatEvent, phoneChatEvents, setDispatcherEnabledFromPhone,
} from './mobile-dispatcher';
import {
  buildDispatcherSettings, buildForgetConfirmation, clearDispatcherChatFromPhone, forgetDispatcherFromPhone, setDispatcherModelsFromPhone, updateDispatcherFromPhone,
} from './mobile-dispatcher-settings';
import { getDispatcherState, onDispatcherChanged } from './dispatcher/dispatcher-service';
import { grantRequestPlaces } from './grant-request-places';
import { helperRoutingRevision, onHelperRoutingChanged } from './helper-routing';
import { HELPER_ROUTING_CHANGED_EVENT, helperRoutingCapability, mobileHelperRouting, runHelperRoutingUpdate } from './mobile-helper-routing';
import { minimalRouting } from '../../shared/helper-routing';
import { resolveOrchestrationPolicies } from './orchestration-policy';
import { MOBILE_SLASH_COMMANDS_MAX, latestSlashCommands, remoteChatEvent } from './annex-chat-echo';
import { buildMobileHelperRequests, runHelperCommand } from './mobile-helper-requests';
import { onStartRequestsChanged } from './helper-start-requests';
import {
  GRANT_REQUEST_OPENED_EVENT, GRANT_REQUEST_RESOLVED_EVENT, buildMobileGrantRequests, grantOpenedPayload, grantSnapshotForPeer, runGrantCommand, toMobileGrantRequest,
  type GrantRequestPlaces,
} from './mobile-grant-requests';
import { onGrantRequestsChanged } from './grant-requests';
import { getAppUpdateStatus, onAppUpdateChanged, checkAppUpdate, requestAppUpdate, cancelAppUpdate } from './app-update-request';
import { APP_UPDATE_CHANGED_EVENT, APP_UPDATE_IDLE_WAIT_MS } from '../../shared/app-update';
import { onDisposeRequestsChanged } from './helper-dispose-requests';
import { MOBILE_ATTACHMENTS_CAPABILITY, MobileAttachmentService, MobileUploadError, isFileUploadContentType, isUploadContentType, readCappedBody } from './mobile-attachments';
import { sniffImage } from './agent-runtime/chat-attachments';

import type Bonjour from 'bonjour-service';
import type { Service } from 'bonjour-service';
import { createBonjour, markMdnsStopped, markMdnsUp } from './annex-mdns';
import { withReachableAs } from './annex-reach';
import * as networkChannel from './annex-network-channel';
import * as annexControl from './annex-control';
import { createPtyInputPacer, type PtyInputFrame, type PtyInputPacer } from './annex-pty-input-pacer';
import { CLIPBOARD_IMAGE_MAX_BASE64 } from '../../shared/annex-binary-limits';
import { CONTROL_FRAME_MAX_BYTES, CONTROL_REQUEST_HEADERS, decodeControlBody, type ControlHttpRequest } from '../../shared/annex-control-protocol';
import * as membership from './annex-network-membership';
import * as agentCalls from './annex-agent-calls';
import { notePairingRenewed } from './annex-pairing-renewal';
import { receiveCapacityProbe } from './handoff-capacity-host';
import { receiveQuotaForecastProbe } from './quota-forecast-host';
import { receiveNetworkHandoff, receiveHandoffTransfer } from './handoff-host';
import { cachedRepoKeys } from './project-repo-keys';
import { NETWORK_MESSAGE_MAX_BYTES, NETWORK_PROTOCOL_VERSION, parseNetworkMessage, phoneMemberRecord } from '../../shared/annex-network-protocol';
import { parseAgentAddress, routeOf } from '../../shared/agent-address';
import { createDiagRedactor } from '../telemetry/diag-redaction';
import * as annexEventBus from './annex-event-bus';
import * as annexSettings from './annex-settings';
import { annexNetworkProfile } from './annex-network-profile';
import { listenPreferringPort, type ListenFn } from './annex-listen';
import { buildPairingUrl, pairingHosts } from './annex-pairing-url';
import * as annexIdentity from './annex-identity';
import * as annexPeers from './annex-peers';
import { authorize, authorizeControlLink, isRefusal, reauthorize, refuse, stillAuthorized, type AnnexAuthRefusal, type AnnexAuthResult, type AnnexAuthorizerDeps, type AnnexCaller, type AnnexPrincipal } from './annex-authorizer';
import { devicesChanged, onDevicePresenceChanged } from './annex-device-signal';
import { annexStatusChanged } from './annex-status-signal';
import { onBoardChanged, onRosterChanged } from './group-change-signal';
import { onImportsChanged } from './project-import/change-signal';
import { IMPORT_CHANGE_EVENTS_FEATURE, PROJECT_IMPORTS_CHANGED_EVENT } from '../../shared/import-change-events';
import { BULLETIN_CHANGED_EVENT, GROUP_CHANGE_EVENTS_FEATURE, ROSTER_CHANGED_EVENT, type ChangedGroupIds } from '../../shared/group-change-events';
import * as projectStore from './project-store';
import * as agentConfig from './agent-config';
import { deleteAgent, isAgentDeleteMode } from './agent-delete';
import { isDisposedAgent } from '../../shared/agent-helpers';
import * as ptyManager from './pty-manager';
import * as themeService from './theme-service';
import { getActiveTheme, resolveAnnexTheme, type AnnexTheme } from './active-theme-store';
import * as eventReplay from './annex-event-replay';
import * as permissionQueue from './annex-permission-queue';
import * as mobileDispatcherHelpers from './mobile-dispatcher-helpers';
import * as controllerShellIdentity from './controller-shell-identity';
import { registerControllerShells } from './pty-shell-sessions';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import { readKey as readPluginStorageKey, writeKey as writePluginStorageKey } from './plugin-storage';
import { groupProjectRegistry } from './group-project-registry';
import { groupProjectHost } from './group-project-host';
import { postLegacyGroupMessage } from './group-project-legacy-message';
import * as groupProjectNetwork from './group-project-network';
import type { GroupWriteAuthority } from './group-project-write-authority';
import { humanGroupRoles, HumanGroupRolesError } from './human-group-roles';
import { HUMAN_GROUP_ROLES_CAPABILITY, HUMAN_GROUP_ROLES_LIMITS, isHumanGroupRoleChange } from '../../shared/human-group-roles';
import { agentRegistry } from './agent-registry';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import * as fileService from './file-service';
import * as gitService from './git-service';
import { gitEffectFence } from './annex-git-fence';
import { resolveGitTarget, resolveConfinedWorktreeById, redactHomePath, GitTargetError, type GitTargetSelection, type WorktreeConfinementDeps } from './annex-git-target';
import { isValidRemoteWorktreeId } from '../../shared/remote-worktree';
import * as gitRead from './annex-git-read';
import { shell, app } from 'electron';
import { normalizeSessionEvents, buildSessionSummary, paginateEvents, SUMMARY_TRANSCRIPT_MAX_BYTES } from './session-reader';
import { isSessionCapable, getProvider } from '../orchestrators';
import { getAgentRuntime, isChatAgent, onChatEvent } from './agent-runtime';
import type { ChatEventListener, InstallationOutput } from './agent-runtime/chat-event-bus';
import { heldAgentIdentityKey } from './held-agent-identity';
import { localMemberObservation } from './group-project-member-status';
import { chatDetailedStatus } from '../../shared/chat-agent-status';
import { CHAT_FILE_MAX_BYTES, CHAT_IMAGE_MAX_BYTES, type ChatEvent, type ChatSessionState, type AgentRuntime } from '../../shared/chat';
import { deliverWithRuntime } from './deliver-with-runtime';
import { injectPtyText } from './agent-runtime/pty-input';
import { AgentStoppingError } from './agent-runtime/agent-stopping';
import { spawnAgent, killAgent, getAvailableOrchestrators, isHeadlessAgent, resolveOrchestrator } from './agent-system';
import { appLog } from './log-service';
import { every, socketLiveness } from './timing';
import { trackOperation } from './main-stall-monitor';
import { SoundPackImportError } from './sound-pack-import-model';
import { soundPackImportHost } from './sound-pack-import-host';
import { SOUND_PACK_IMPORT_LIMITS, type SoundPackImportCommit } from '../../shared/remote-sound-pack-import';
import { buildChatPage } from './annex-chat-pages';
import { readControllerChat, resetControllerChatReads } from './annex-controller-chat';
import { forgetAppendedNotes, MOBILE_PERSISTENT_APPROVALS, OUTER_TOOL_INPUT_MAX_BYTES, PERMISSION_INPUT_MAX_BYTES, boundChatEvent, boundToolInput, toolInputSizeBucket } from './annex-chat-bounds';
import { ICON_TEMPORARILY_UNAVAILABLE, TEMPORARY_FAILURE_RETRY_MS as ICON_RETRY_MS, readIconImage, type IconImage } from './icon-images';

/**
 * Check if an agent is currently running in any execution mode.
 * Centralises the compound check so new execution modes only need updating here.
 */
function isAgentRunning(agentId: string): boolean {
  return ptyManager.isRunning(agentId) || isHeadlessAgent(agentId) || isChatAgent(agentId);
}
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { IPC } from '../../shared/ipc-channels';
import type { DigestSince } from '../../shared/group-project-types';
import { decodeDigestSince, SINCE_CHANNELS_PARAM } from '../../shared/digest-since';
import { getDispatcherPresence, onDispatcherPresenceChanged } from './dispatcher-presence';
import { THEMES } from '../../renderer/themes';
import { generateQuickName } from '../../shared/name-generator';
import { generateQuickAgentId } from '../../shared/agent-id';
import { HostAvailabilityError } from './host-availability';
import { observeQuickAgents, startQuickAgent } from './quick-agent-service';
import { knownQuickAgents, observeQuickAgentRuntimes, quickAgentExitOutcome, quickRuntimeIsCurrent, type QuickAgentRun } from './quick-agent-events';
import { captureReadOnlyProjectWitness, captureReadOnlyAgentTargetWitness } from './read-only-agent-target-witness';
import { resolveAgentConfigTarget } from './agent-config-reader';
import { ANNEX_PROTOCOL_VERSION } from '../../shared/types';
import { handshakeAttributes, parseTelemetryHello, telemetryHelloAck } from '../telemetry/annex-handshake';
import { rememberAnnexIncidentPhone, rememberAnnexIncidentTrace } from '../telemetry/feedback-incident';
import { currentRequestTraceparent, tel, withRemoteParent } from '../telemetry/facade';
import { annexCommandFlow } from '../telemetry/annex-telemetry';
import { traceHttpResponse } from '../telemetry/annex-request';
import { validatedTraceparent } from '../telemetry/trace-context';
import { chatEventTraceparent } from '../telemetry/chat-trace-context';
import {
  annexRestFlow,
  pairResultFor,
  recordBroadcast,
  recordClients,
  recordControlDenied,
  recordChatPageOverflow,
  recordFrameOverLimit,
  recordToolInputSize,
  recordPairServed,
  recordReplay,
  recordServerStarted,
  recordSnapshot,
  recordSnapshotBuild,
  recordSnapshotFailure,
  recordTlsFallback,
  restTraceparent,
  type SnapshotResult,
  type SnapshotTrigger,
  wsTraceparent,
} from '../telemetry/annex-telemetry';
import { validateAgentGitName } from '../../shared/agent-name';
import { ANNEX_BUFFER_HEADERS, annexPtyHost } from '../../shared/annex-pty';
import { detectWindowsPty } from '../util/windows-pty';
import { readStartupStatus } from './startup-status';
import type {
  AnnexStatus,
  AnnexPeer,
  AgentHookEvent,
  AgentDetailedStatus,
  AgentDetailedState,
  AgentExecutionMode,
  HookEventKind,
  ThemeColors,
  ThemeGradients,
} from '../../shared/types';
import { assertAllowedPath } from './path-sandbox';
import { projectFileOperation, RemoteFileError } from './annex-project-files';
import { MOBILE_PROJECT_FILES_CAPABILITY, type RemoteFileRequest } from '../../shared/annex-files';
import { HostRelationshipDependencies } from './remote-relationships-host';
import { RemoteRelationships, RelationshipError } from './remote-relationships';
import { dispatchRelationshipRoute, type RelationshipRouteRequest } from './remote-relationships-routes';
import { remoteHandoffPolicy } from './remote-handoff-policy-host';
import { HandoffPolicyError } from './remote-handoff-policy';
import { dispatchHandoffPolicyRoute } from './remote-handoff-policy-routes';
import { annexAgentHelperTemplates } from './annex-agent-helper-template-host';
import { AgentHelperTemplateError } from './annex-agent-helper-template';
import { AGENT_HELPER_TEMPLATE_LIMITS } from '../../shared/remote-agent-helper-template';
import { recoverPairing, removeOwnPairing, SelfPairingReviews, type SelfPairingWitness } from './annex-pairing-recovery';
import { parsePairingRecoveryRequest } from '../../shared/annex-pairing-recovery';
import { freshSavedPairing, savedPairingIncarnation } from './annex-pairing-incarnation';
import { VOICE_BODY_MAX_BYTES, VOICE_ROUTES, answerVoiceRoute, createVoiceStartAbortController, badRequestAnswer, notPairedAnswer, publishVoiceAnswer, voiceAdmissionAssertion, voiceRouteTakesBody, type VoiceHttpAnswer, type VoiceRouteKind } from './annex-voice-routes';
import { isVoiceBrokerHeartbeat, type VoiceBrokerCaller, type VoiceBrokerEvent } from '../../shared/voice-broker';
import { VoiceAdmissions, type VoiceBinding } from './annex-voice-admission';
import { EVERY_PAIRING, onPairingRetired } from './pairing-bindings';
import { HostOperationError } from './annex-host-operations';
import { createAnnexAgentIcons } from './annex-agent-icon-host';
import { createAnnexAgentInstructions } from './annex-agent-instructions-host';
import { AGENT_INSTRUCTIONS_ERROR_PREFIX, AGENT_INSTRUCTIONS_LIMITS } from '../../shared/remote-agent-instructions';
import { createAnnexManagedSetup } from './annex-managed-setup-host';
import { MANAGED_SETUP_PREFIX, MANAGED_SETUP_LIMITS } from '../../shared/remote-managed-setup';
import { createAnnexAgentProviderSkills } from './annex-agent-provider-skills-host';
import { AGENT_PROVIDER_SKILLS_ERROR_PREFIX, AGENT_PROVIDER_SKILLS_LIMITS } from '../../shared/remote-agent-provider-skills';
import { createAnnexGroupBoard } from './annex-group-board-host';
import { GROUP_BOARD_ERROR_PREFIX, GROUP_BOARD_LIMITS } from '../../shared/remote-group-board';
import { createAnnexGroupScope } from './annex-group-scope-host';
import { createAnnexGroupScopeApply } from './annex-group-scope-apply-host';
import { GROUP_SCOPE_APPLY_PREFIX, GROUP_SCOPE_APPLY_LIMITS } from '../../shared/remote-group-scope-apply';
import { GROUP_SCOPE_ERROR_PREFIX, GROUP_SCOPE_LIMITS, decodeGroupScopeQuery } from '../../shared/remote-group-scope';
import { createAnnexNotificationSettingsRead } from './annex-notification-settings-host';
import { createAnnexManagedLibraryRead } from './annex-managed-library-host';
import type { ManagedReadsReply } from './annex-managed-reads';
import type { ManagedWritesReply } from './annex-managed-writes';
import { MANAGED_WRITES_LIMITS } from '../../shared/remote-managed-writes';
import type { GroupParityReply } from './annex-group-parity';
import { GROUP_PARITY_INJECT_BODY_MAX_BYTES, GROUP_PARITY_MEMBERSHIP_BODY_MAX_BYTES } from '../../shared/remote-group-parity';
import type { GoobersParityReply } from './annex-goobers-parity';
import { GOOBERS_PARITY_CONTROL_BODY_MAX_BYTES, GOOBERS_PARITY_VALIDATE_BODY_MAX_BYTES } from '../../shared/remote-goobers-parity';
import { createAnnexAgentAppDefaultsRead } from './annex-agent-app-defaults-host';
import { createAnnexOtherAppPreferencesRead } from './annex-other-app-preferences-host';
import { combinePrivateReadAssertions, sendPrivateJson } from './annex-private-read';
import { createAnnexAgentProviderMcp } from './annex-agent-provider-mcp-host';
import { createAnnexAgentPermissions } from './annex-agent-permissions-host';
import { AGENT_PROVIDER_MCP_ERROR_PREFIX, AGENT_PROVIDER_MCP_LIMITS } from '../../shared/remote-agent-provider-mcp';
import { AGENT_PERMISSIONS_ERROR_PREFIX, AGENT_PERMISSIONS_LIMITS } from '../../shared/remote-agent-permissions';
import { createAnnexFolderSettings } from './annex-folder-setting-host';
import { captureDeletePatchArtifactRequester, respondDeletePatchArtifactRead } from './annex-delete-patch-artifacts';
import { hostDeletePatchArtifacts } from './delete-patch-artifact-host';
import { hostDeletePatchCommands } from './delete-patch-command-host';
import { dispatchDeletePatchReadRoute } from './delete-patch-read-routes';
import { DeletePatchReviewError } from './delete-patch-reviews';
import type { HumanPatchReviewCaller } from './delete-patch-reviews';
import { DELETE_PATCH_COMMAND, DELETE_PATCH_VIEWER_FEATURE, DELETE_PATCH_EXECUTOR_FEATURE } from '../../shared/delete-patch-command';
import { DELETE_PATCH_CAPABILITY, DELETE_PATCH_COMMAND_MAX_BYTES } from '../../shared/delete-patch-wire';
import { DeletePatchReceiptDispatcher, DeletePatchReceiptError, deletePatchExecutorEnabled } from './delete-patch-receipt';
import { AGENT_ICON_ERROR_PREFIX, AGENT_ICON_LIMITS } from '../../shared/remote-agent-icon';
import { FOLDER_SETTING_ERROR_PREFIX, FOLDER_SETTING_LIMITS } from '../../shared/remote-folder-setting';
import { HOST_OPERATION_LIMITS } from '../../shared/remote-host-operation';
import { AnnexStreamScopes, AnnexStreamScopeError } from './annex-stream-scope';
import { ANNEX_STREAM_SCOPE_FRAME, ANNEX_STREAM_SCOPE_FEATURE } from '../../shared/annex-stream-scope';
import { createTerminalDropHost } from './annex-terminal-file-drops';
import { TerminalDropError, type TerminalDropTarget } from './terminal-file-drop';
import { TERMINAL_FILE_DROP_LIMITS } from '../../shared/terminal-file-drop';
import { RemoteFileWatches, RemoteFileWatchError } from './remote-file-watches';
import { fileWatchTarget } from './annex-file-watch-target';
import { REMOTE_FILE_WATCH_LIMITS, REMOTE_FILE_WATCH_HEADER, isRemoteWatchUuid, parseRemoteWatchCredential, parseRemoteWatchIntent } from '../../shared/remote-file-watch';
import { HANDOFF_ARTIFACT_LIMITS, isArtifactId } from '../../shared/handoff-artifacts';
import { artifactHost, artifactPeerOwner } from './handoff-artifact-host';
import { artifactFailure } from './handoff-artifact-errors';

// ---------------------------------------------------------------------------
// Server state
// ---------------------------------------------------------------------------

/** Check if a CORS origin is allowed (file:// or localhost). */
function isAllowedCorsOrigin(origin: string): boolean {
  if (!origin) return false;
  if (origin === 'file://') return true;
  try {
    const parsed = new URL(origin);
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

// Pairing port (plain HTTP): POST /pair, GET /api/v1/identity, OPTIONS
const mobileCommands = new MobileCommandService();
const operationReceipts = new OperationReceipts();
const mobileAttachments = new MobileAttachmentService();
const relationshipOperations = new RemoteRelationships(new HostRelationshipDependencies());
/** Explicit session-only mobile pairing never writes the peer store. */
const mobileSessionPeers = new Map<string, AnnexPeer>();
function findPairedPeer(fingerprint: string): AnnexPeer | undefined {
  return mobileSessionPeers.get(fingerprint) ?? annexPeers.getPeer(fingerprint);
}
const privateStreamScopes = new AnnexStreamScopes<WebSocket>();
const streamScopeRequested = new WeakSet<WebSocket>();
const humanPairings = new HumanPairingLifetimes((fingerprint) => {
  const peer = findPairedPeer(fingerprint);
  return peer ? { peer, session: mobileSessionPeers.has(fingerprint) } : undefined;
}, annexPeers.trustOf);

const mobileStartingAgents = new Map<string, { cancelled: boolean }>();
function finishMobileStart(agentId: string, start: { cancelled: boolean }): void {
  if (mobileStartingAgents.get(agentId) === start) mobileStartingAgents.delete(agentId);
}
let pairingServer: http.Server | null = null;
let pairingPort = 0;

// Main port (TLS with mTLS): all authenticated endpoints + WSS
let tlsServer: https.Server | null = null;
/** Answers 503 to everything when the TLS server couldn't be created. Nothing authenticated is ever served without TLS. */
let httpServer: http.Server | null = null;
/** Includes sockets still waiting for a TLS handshake, HTTP headers, or a WebSocket upgrade. */
const incomingSockets = new Set<import('stream').Duplex>();
/**
 * Underlying sockets executing a PATCH /api/v1/app/settings request (e.g., annex.on=false
 * or annex.reset) that may call stop() before the 409 committed reply is written.
 */
const appSettingsShutdownGraceSockets = new Map<import('stream').Duplex, { count: number; deferred: boolean }>();
const APP_SETTINGS_SHUTDOWN_GRACE_MS = 2_000;

function resolveTrackedSocket(socket: import('stream').Duplex | null | undefined): import('stream').Duplex | null {
  if (!socket) return null;
  if (incomingSockets.has(socket)) return socket;
  const parent = (socket as { _parent?: import('stream').Duplex })._parent;
  if (parent && incomingSockets.has(parent)) return parent;
  return null;
}
let wss: WebSocketServer | null = null;
// Existing lifecycle observations, forwarded on the existing status transport. No starts or writes.
onProviderRecoveryChanged(() => { if (wss) broadcastSnapshotRefresh(); });
onAgentDisplayState((agentId, status) => {
  if (wss) { broadcastAndBuffer('agent:status', { agentId, status }); pushAgentObservation(agentId); }
});
let bonjour: InstanceType<typeof Bonjour> | null = null;
let bonjourService: Service | null = null;
/** Publishes the advertisement again (after a dead mDNS socket, or on wake); set while the server runs. */
let republishBonjour: (() => void) | null = null;
let republishTimer: ReturnType<typeof setTimeout> | null = null;
/** Stops pushing network changes to phones. */
let unsubMembership: (() => void) | null = null;
/** How long to wait before replacing an mDNS socket that couldn't start. */
const MDNS_RESTART_DELAY_MS = 30_000;
let serverPort = 0; // Main TLS port
let boundHost = ''; // networkProfile.host while running
/** Listener ports taken by something else at the last start (#3608), and where Annex listens instead. */
let listenerPortsMoved: NonNullable<AnnexStatus['listenerPortsMoved']> = {};
let serverGeneration = 0;
const pendingListens = new Set<() => void>();
let currentPin = '';
let currentPinIssuedAt = 0;
let pinRotationTimer: ReturnType<typeof setTimeout> | null = null;
/** How long a PIN can be used, and how long after it was used or replaced it is still recognised. */
const PIN_TTL_MS = 10 * 60 * 1000;
/** How long a peer paired by PIN has to connect for the first time, counted from when it paired (#4410). */
const FIRST_CONNECTION_GRACE_MS = 10 * 60 * 1000;
/**
 * Wrong PINs from any address, across PINs, before pairing is paused for the whole
 * install, on top of the per-address limit. Only a successful pairing or the person
 * reopening pairing in Settings resets it.
 */
const PIN_FAILURE_LIMIT = 10;
let pinFailures = 0;
let pairingPaused = false;
/** PINs that paired a device, kept for their lifetime so a retry after a lost answer can be told apart from a second device. */
interface SpentPin { pin: string; expiresAt: number; fingerprint: string; certFingerprint: string; response: Record<string, unknown> }
const spentPins: SpentPin[] = [];
/** PINs that ran out or were replaced unused, kept for a while so the answer can say so. */
const expiredPins: Array<{ pin: string; until: number }> = [];
/** Test harness only: the PIN stays usable for any number of pairings. */
let pinReusable = false;
/** Peers paired by PIN that haven't made a pinned connection yet, with when they're dropped if they never do. */
const awaitingFirstConnection = new Map<string, number>();
/** Fingerprints already logged as needing pairing again, so a retrying peer doesn't fill the log. */
const loggedRefusals = new Set<string>();

// Tag WebSocket connections with auth type for security gating
type WsAuthType = 'bearer' | 'mtls';
const wsAuthTypes = new WeakMap<WebSocket, WsAuthType>();
// Track peer fingerprint per WebSocket connection (for mTLS connections)
let nextStatusConnection = 0;
const statusConnections = new WeakMap<WebSocket, { epoch: number; connectedAt: string; transport: AnnexLiveLink['transport']; host?: string; port?: number }>();
const wsPeerFingerprints = new WeakMap<WebSocket, string>();
/** The certificate each WebSocket authenticated with; its messages count only while the peer still pins it. */
const wsPeerPins = new WeakMap<WebSocket, string>();
/**
 * The effective pairing a socket was admitted under, as {@link pairingIncarnationNow} named it then
 * ('' when its device had no pairing then).
 */
const wsPeerIncarnations = new WeakMap<WebSocket, string>();
/** A session-only pairing's own token: it never shares a saved row's incarnation. */
const sessionPairingTokens = new WeakMap<AnnexPeer, string>();
/**
 * The pairing that admits `fingerprint` now, as {@link findPairedPeer} picks it: a session-only
 * pairing first (its own token), else the saved row's incarnation; '' when there is neither.
 */
function pairingIncarnationNow(fingerprint: string): string {
  const session = mobileSessionPeers.get(fingerprint);
  if (session) {
    let token = sessionPairingTokens.get(session);
    if (!token) { token = `session:${randomUUID()}`; sessionPairingTokens.set(session, token); }
    return token;
  }
  const row = annexPeers.getPeer(fingerprint);
  return row ? savedPairingIncarnation(row) ?? '' : '';
}
/** The socket's admitting pairing is still the one in effect (a socket admitted with none is governed by its own checks). */
function admittedPairingCurrent(ws: WebSocket): boolean {
  const fingerprint = wsPeerFingerprints.get(ws);
  const admittedUnder = wsPeerIncarnations.get(ws);
  return !fingerprint || !admittedUnder || admittedUnder === pairingIncarnationNow(fingerprint);
}

// --- Voice broker (docs/contracts/voice-broker-v1.md) ---------------------------------------------
// Callers and their admission are VoiceAdmissions' (annex-voice-admission): this server supplies the
// facts it alone knows, and delivers events and heartbeats only for a socket admitted as that binding.

/** The host's voice module, once a caller has used a voice route (nothing of voice loads before). */
let voiceHost: typeof import('./annex-voice-host') | null = null;
const voiceAdmissions = new VoiceAdmissions({
  pairingIncarnationNow,
  stillAllowed: (principal) => !isRefusal(reauthorize(principal, authorizerDeps)),
  // Annex off (or not yet on): no paired device is authorized, as no request would be (directCaller).
  serverOn: () => !!tlsServer,
  serverGeneration: () => serverGeneration,
});

/** Whether an event socket was admitted as exactly this binding: device, pairing, direction and certificate. */
function socketIsVoiceBinding(ws: WebSocket, caller: VoiceBrokerCaller, bound: VoiceBinding): boolean {
  return wsAuthTypes.get(ws) === 'mtls'
    && wsPeerFingerprints.get(ws) === caller.deviceId
    && wsPeerIncarnations.get(ws) === bound.incarnation
    && wsPeerPins.get(ws) === bound.principal.pin
    && (reverseSockets.has(ws) ? 'reverse' : 'direct') === bound.principal.via;
}

/**
 * The broker's emit: only to the event sockets admitted as that caller's binding, while it is still
 * authorized, in the stream's {type, payload} envelope. A pairing that ended (an unpair, then a late
 * summary_ready) or Annex turned off reaches no one.
 */
function emitVoiceEvent(caller: VoiceBrokerCaller, event: VoiceBrokerEvent): void {
  const bound = voiceAdmissions.bindingOf(caller);
  if (!wss || !bound || voiceAdmissions.authorize(caller) !== 'ok') return;
  const frame = JSON.stringify({ type: event.type, payload: event });
  for (const client of wss.clients) {
    if (!socketIsVoiceBinding(client, caller, bound) || !socketStillPaired(client)) continue;
    safeSend(client, frame);
  }
}

async function loadVoiceBroker() {
  voiceHost ??= await (await import('./voice-loaders')).loadAnnexVoiceHost();
  return voiceHost.annexVoiceBroker({ authorize: (caller) => voiceAdmissions.authorize(caller), emit: emitVoiceEvent });
}

/** A voice.heartbeat frame on an event socket: the caller is the socket's own binding. Never answered. */
function voiceHeartbeat(ws: WebSocket, frame: unknown): void {
  const broker = voiceHost?.existingAnnexVoiceBroker();
  if (!broker || wsAuthTypes.get(ws) !== 'mtls' || !isVoiceBrokerHeartbeat(frame)) return;
  const fingerprint = wsPeerFingerprints.get(ws);
  const admittedUnder = wsPeerIncarnations.get(ws);
  if (!fingerprint || !admittedUnder) return;
  const auth = authorize({ fingerprint, pin: wsPeerPins.get(ws), via: reverseSockets.has(ws) ? 'reverse' : 'direct' }, authorizerDeps);
  if (!auth.ok) return;
  const caller = voiceAdmissions.callerFor(auth.principal, admittedUnder);
  if (caller) broker.heartbeat(caller, frame);
}

/** Tests only: told each time a device's voice calls are ended. */
let voiceDeviceEndedProbe: ((fingerprint: string) => void) | undefined;

/** A device's pairing ended: its voice calls end and can't be resumed, and its bindings are dropped. */
function voiceDeviceEnded(fingerprint: string): void {
  voiceDeviceEndedProbe?.(fingerprint);
  voiceAdmissions.endDevice(fingerprint);
  if (voiceHost) void voiceHost.voiceDeviceRevoked(fingerprint);
}

/** Annex is going off: every device with a voice binding has its calls ended now, and every binding goes. */
function endAllVoiceCalls(): void {
  const devices = voiceAdmissions.endAll();
  if (voiceHost) for (const device of devices) void voiceHost.voiceDeviceRevoked(device);
}

function sendVoiceAnswer(res: http.ServerResponse, answer: VoiceHttpAnswer): void {
  if (res.writableEnded || res.destroyed) return;
  if (answer.retryAfter !== undefined && !res.headersSent) res.setHeader('Retry-After', String(answer.retryAfter));
  sendJson(res, answer.status, answer.body);
}

/**
 * Every /api/v1/mobile/voice route. A device with no pairing in effect is refused before its body is
 * read or the broker (or its provider list) is asked anything; a body is capped before it is parsed,
 * and the caller is checked again once it has arrived.
 */
function voiceRouteHandler(kind: VoiceRouteKind): AnnexHttpRoute['handler'] {
  const handler = async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    // A refused start is logged by its code and status only: no device, body or session.
    const startRefused = (status: number, code: unknown): void => {
      if (kind === 'start') appLog('core:annex', 'info', 'Voice start refused', { meta: { status, code: typeof code === 'string' ? code : 'unknown' } });
    };
    const refusedWith = (answer: VoiceHttpAnswer): VoiceHttpAnswer => {
      startRefused(answer.status, (answer.body as { code?: unknown } | null)?.code);
      return answer;
    };
    const caller = voiceAdmissions.callerFor(ctx.principal, pairingIncarnationNow(ctx.principal.fingerprint));
    if (!caller) { ctx.req.resume(); sendVoiceAnswer(ctx.res, refusedWith(notPairedAnswer())); return; }
    const admitted = voiceAdmissions.fence(caller, () => !isRefusal(ctx.reauthorize()));
    // The answer is published only while this admission holds, and over a reverse connection only while
    // its publication witness does too: both are checked in the writer, with nothing awaited before the write.
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, voiceAdmissionAssertion(admitted));
    ctx.assertRecoveryCurrent = current;
    let body: unknown;
    if (voiceRouteTakesBody(kind)) {
      let raw: string;
      try { raw = (await readCappedBody(ctx.req, VOICE_BODY_MAX_BYTES)).toString(); } catch (err) {
        if (isBodyTooLarge(err)) {
          startRefused(413, 'too_large');
          if (!ctx.res.headersSent && !ctx.res.destroyed && !ctx.res.writableEnded) sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'too_large', maxBytes: VOICE_BODY_MAX_BYTES });
          return;
        }
        sendVoiceAnswer(ctx.res, refusedWith(badRequestAnswer())); return;
      }
      const recheck = ctx.reauthorize();
      if (isRefusal(recheck)) { startRefused(recheck.status, recheck.error); sendJson(ctx.res, recheck.status, { error: recheck.error, message: recheck.message }); return; }
      try { body = JSON.parse(raw); } catch {
        // telemetry-exempt: malformed input receives the fixed bad_request refusal.
        sendVoiceAnswer(ctx.res, refusedWith(badRequestAnswer())); return;
      }
    } else {
      ctx.req.resume();
    }
    const startAbort = kind === 'start' ? createVoiceStartAbortController(ctx.req, ctx.res, ctx.signal) : undefined;
    try {
      const broker = await loadVoiceBroker();
      // The body and the first load can take a while: admission is checked again before the broker starts.
      if (!admitted()) { sendVoiceAnswer(ctx.res, refusedWith(notPairedAnswer())); return; }
      const answer = await answerVoiceRoute(() => broker, caller, kind, ctx.url, match, body, admitted, startAbort?.signal, current);
      if (answer.status !== 200) refusedWith(answer);
      const onAbandoned = (): void => { appLog('core:annex', 'info', 'Voice start not delivered; call ended', { meta: { kind } }); };
      const published = await publishVoiceAnswer(ctx.res, answer, current, () => broker, caller, kind,
        answer.status === 200 ? startRefused : undefined, onAbandoned);
      if (published.abandoned) onAbandoned();
    } finally {
      startAbort?.dispose();
    }
  };
  // Every voice answer (a call's words, an SDP answer) is a private read: over a reverse connection it takes the
  // publication witness, is checked again at the control send, and is never kept for a replay.
  return Object.assign(handler, { privateRead: true as const });
}

/**
 * Virtual /ws clients serving a reverse subscription (#3613 P4): a member this
 * machine opened a control connection to, receiving this machine's stream over
 * it. Authorized as reverse wherever a socket is checked.
 */
const reverseSockets = new WeakSet<WebSocket>();
/**
 * Shells a controller spawned over `pty:spawn-shell`, by session id (#2476).
 * Their output goes to that controller only, and they end when it disconnects.
 */
const shellOwners = new Map<string, WebSocket>();
onDevicePresenceChanged(() => {
  humanPairings.observe(); privateStreamScopes.revalidate();
  for (const ws of wss?.clients ?? []) if (!firstSnapshotWaiters.has(ws)) issuePrivateStreamScope(ws);
});
const streamScopeOwner = (fingerprint: string, pin: string | undefined, via: 'direct' | 'reverse') => JSON.stringify([fingerprint, pin, via]);
let terminalDropHost: ReturnType<typeof createTerminalDropHost> | undefined;
function getTerminalDropHost() {
  return terminalDropHost ??= createTerminalDropHost(path.join(app.getPath('userData'), 'terminal-file-drops'), process.platform === 'win32' ? 'cmd' : 'posix', annexControl.SEEN_TTL_MS);
}

/**
 * Reclaims what a crash left in the terminal file-drop storage: staging and retained files past their bounded
 * expiry. Called at app ready (#4107), so it runs even if Annex is never opened, and again on every Annex start.
 * A missing storage directory is a no-op; it never creates one. A failure is logged and never thrown.
 */
export function reclaimTerminalDropStorage(): void {
  void Promise.resolve().then(() => getTerminalDropHost().startExisting()).catch(() => { appLog('core:annex', 'warn', 'Terminal drop storage cleanup unavailable', { meta: { code: 'terminal_drop_cleanup_unavailable' } }); });
}

function issuePrivateStreamScope(ws: WebSocket): void {
  if (wsAuthTypes.get(ws) !== 'mtls' || !streamScopeRequested.has(ws) || privateStreamScopes.tokenFor(ws)) return;
  const fingerprint = wsPeerFingerprints.get(ws); if (!fingerprint) return;
  const server = tlsServer, generation = serverGeneration, pairing = humanPairings.capture(fingerprint);
  const current = () => { if (!server || tlsServer !== server || serverGeneration !== generation || !pairing.current() || ws.readyState !== WebSocket.OPEN || !controlStillAllowed(ws)) throw new Error('annex_stream_scope_retired'); };
  try {
    const token = privateStreamScopes.issue(ws, streamScopeOwner(fingerprint, wsPeerPins.get(ws), reverseSockets.has(ws) ? 'reverse' : 'direct'), current);
    // Direct to this socket only: no replay, renderer broadcast or payload diagnostic.
    current(); ws.send(JSON.stringify({ type: ANNEX_STREAM_SCOPE_FRAME, payload: { version: 1, token } }));
  } catch { privateStreamScopes.revalidate(); }
}

/**
 * The claim each owned shell id was taken with, made anew by every spawn
 * (#3613): a spawn still starting acts only while its own claim stands, so a
 * disconnect, a close, or anyone claiming the id again voids it.
 */
const shellReservations = new Map<string, object>();
const MAX_SHELLS_PER_CONNECTION = 8;
const MAX_SHELL_SESSION_ID_LENGTH = 128;

let unsubHelperRouting: (() => void) | null = null;
let unsubPtyData: (() => void) | null = null;
let unsubHookEvent: (() => void) | null = null;
let unsubChatEvent: (() => void) | null = null;
let unsubPtyExit: (() => void) | null = null;
let unsubAgentSpawned: (() => void) | null = null;
let unsubPermissionRequest: (() => void) | null = null;
let unsubGroupProjectChanged: (() => void) | null = null;
let unsubBulletinMessage: (() => void) | null = null;
let unsubGroupChanges: (() => void) | null = null;
let unsubImportChanges: (() => void) | null = null;
let unsubGroupProjectRegistry: (() => void) | null = null;
let unsubActionSnapshots: (() => void) | null = null;
let unsubHelperRequests: (() => void) | null = null;
let unsubDispatcher: (() => void) | null = null;
let unsubDispatcherPresence: (() => void) | null = null;
let unsubAppUpdate: (() => void) | null = null;
let staleEvictionInterval: ReturnType<typeof setInterval> | null = null;

// Server-side WebSocket heartbeat: detect dead controller connections (e.g. mobile app killed)
const SERVER_HEARTBEAT_INTERVAL_MS = 30_000; // 30s ping interval
const wsLiveness = new Map<WebSocket, ReturnType<typeof socketLiveness>>();
const heartbeatSweep = every(() => {
  if (!wss) return;
  try { endUnauthorizedDetachedShells(); } catch (err) {
    appLog('core:annex', 'error', 'Ending unauthorized detached shells failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
    tel.exception(Object.assign(new Error('annex_detached_shell_sweep_failed'), { stack: undefined }), { origin: 'main', handled: true });
  }
}, SERVER_HEARTBEAT_INTERVAL_MS, { unref: false });
/** Sockets that locked this screen ("Controlled by"): mTLS from anything but a fellow network member. */
const lockingSockets = new WeakSet<WebSocket>();

/** Whether the satellite session is currently paused (tracks across reconnects). */
let sessionPaused = false;
/** Fingerprint of the controller that owns the current session pause (lock). */
let sessionPauseOwner: string | null = null;

/**
 * Release the mTLS session-pause lock only when no mTLS clients remain.
 * Returns true if the lock was released, false if other clients are still
 * connected and the lock is kept (LB-OA-2026-05-01).
 *
 * The lock must NOT be released just because the "owner" fingerprint
 * disconnects — other controllers may still be connected, so the satellite
 * should remain locked until ALL mTLS clients are gone.
 */
function releaseMtlsLockIfLastClient(hasMtlsClient: boolean): boolean {
  if (hasMtlsClient) return false;
  sessionPaused = false;
  sessionPauseOwner = null;
  return true;
}

/** Unsubscribe all event bus listeners to prevent accumulation on restart cycles. */
let unsubNotices: (() => void) | undefined;

function unsubscribeEventBus(): void {
  offObservationSources?.(); offObservationSources = undefined;
  for (const off of ptyObservationListeners.values()) off();
  ptyObservationListeners.clear(); observationRevisions.clear(); observationProjectPaths.clear();
  unsubNotices?.();
  unsubNotices = undefined;
  unsubAppUpdate?.();
  unsubAppUpdate = null;
  unsubPtyData?.();
  unsubHookEvent?.();
  unsubChatEvent?.();
  unsubPtyExit?.();
  unsubAgentSpawned?.();
  unsubPermissionRequest?.();
  unsubGroupProjectChanged?.();
  unsubBulletinMessage?.();
  unsubGroupChanges?.();
  unsubImportChanges?.();
  unsubGroupProjectRegistry?.();
  unsubActionSnapshots?.();
  unsubHelperRequests?.();
  unsubDispatcher?.();
  unsubDispatcherPresence?.();
  unsubHelperRouting?.();
  unsubHelperRouting = null;
  unsubPtyData = null;
  unsubHookEvent = null;
  unsubChatEvent = null;
  unsubPtyExit = null;
  unsubAgentSpawned = null;
  unsubPermissionRequest = null;
  unsubGroupProjectChanged = null;
  unsubBulletinMessage = null;
  unsubGroupChanges = null;
  unsubImportChanges = null;
  unsubGroupProjectRegistry = null;
  unsubActionSnapshots = null;
  unsubHelperRequests = null;
  unsubDispatcher = null;
  unsubDispatcherPresence = null;
}

// ---------------------------------------------------------------------------
// Detailed status cache (Issue 3)
// ---------------------------------------------------------------------------

const detailedStatusCache = new Map<string, AgentDetailedStatus>();
const STALE_THRESHOLD_MS = 30_000;

function hookEventToDetailedStatus(event: AgentHookEvent): AgentDetailedStatus {
  const KIND_STATE_MAP: Record<HookEventKind, AgentDetailedState> = {
    pre_tool: 'working',
    post_tool: 'idle',
    tool_error: 'tool_error',
    stop: 'idle',
    notification: 'idle',
    permission_request: 'needs_permission',
    permission_resolved: 'idle',
  };

  if (event.terminalState) {
    return { state: event.terminalState, message: event.terminalState === 'working' ? 'Working' : 'Idle', timestamp: event.timestamp };
  }

  const state = KIND_STATE_MAP[event.kind] || 'idle';
  let message = 'Idle';

  switch (event.kind) {
    case 'pre_tool':
      message = event.toolVerb || 'Working';
      break;
    case 'post_tool':
      message = 'Thinking';
      break;
    case 'tool_error':
      message = event.toolName ? `${event.toolName} failed` : 'Tool failed';
      break;
    case 'stop':
      message = 'Idle';
      break;
    case 'notification':
      message = event.message || 'Notification';
      break;
    case 'permission_request':
      message = event.permissionReason || 'Needs permission';
      break;
    case 'permission_resolved':
      message = 'Thinking';
      break;
  }

  return { state, message, toolName: event.toolName, timestamp: event.timestamp };
}

/**
 * `chatState` lets a chat event say the state it moves to before the runtime
 * reports it: turn_started is published before the runtime sets 'running'.
 */
function getDetailedStatus(agentId: string, chatState?: ChatSessionState): AgentDetailedStatus | null {
  const terminalPrompt = terminalPromptState.get(agentId);
  if (terminalPrompt) return { ...terminalPrompt, state: 'needs_permission' };
  let status = detailedStatusCache.get(agentId);

  // Clear stale statuses (except needs_permission, which persists)
  if (status && status.state !== 'needs_permission' && status.state !== 'waiting_input' && Date.now() - status.timestamp > STALE_THRESHOLD_MS) {
    detailedStatusCache.delete(agentId);
    status = undefined;
  }

  // A chat agent's hook status only moves on tool and permission events, so
  // a long think or tool call goes stale mid-turn. Its chat session's state
  // says Working, as the app's chat header does (#2208).
  const runtime = getAgentRuntime(agentId);
  if (runtime?.kind === 'chat' && runtime.isRunning()) {
    status = chatDetailedStatus({ status: 'running' }, status, { state: chatState ?? runtime.getState(), turnStartedAt: runtime.getTurnStartedAt?.() ?? null });
  }
  return status ?? null;
}

// ---------------------------------------------------------------------------
// Live chat status push (#2211)
// ---------------------------------------------------------------------------

/** Last status pushed per chat agent, as a key, so repeated states aren't re-sent. */
const lastChatStatusPush = new Map<string, string>();

/** The chat session state a chat event moves to, or null when it isn't a state transition. */
function chatStateTransition(event: ChatEvent): ChatSessionState | null {
  switch (event.type) {
    case 'session_state': return event.data.state;
    case 'turn_started': return 'running';
    case 'turn_ended': return 'idle';
    default: return null;
  }
}

/**
 * Satellites and the iOS app get a chat agent's status from snapshots, and
 * between snapshots only from hook events, which a chat agent makes only for
 * tools, permissions and turn ends. So a turn that thinks before its first
 * tool showed Done (#2211). On each chat state transition this pushes the
 * status the snapshot would report, as `agent:status` with `detailedStatus`.
 * Streamed chunks and other events push nothing.
 */
function pushChatStatus(event: ChatEvent, audience?: LiveAudience): void {
  const agentId = event.agentId;
  if (event.type === 'session_ended') {
    lastChatStatusPush.delete(agentId);
    return;
  }
  // Pending-card changes must publish even when the detailed status key is identical.
  if (!trackedQuickAgents.has(agentId) && ['session_state', 'turn_started', 'turn_ended', 'permission_request', 'permission_resolved', 'question', 'question_resolved'].includes(event.type)) {
    pushAgentObservation(agentId, audience, chatStateTransition(event) ?? undefined);
  }
  const chatState = chatStateTransition(event);
  if (!chatState) return;
  const runtime = getAgentRuntime(agentId);
  if (runtime?.kind !== 'chat' || !runtime.isRunning()) return;
  if (chatState !== 'running' && chatState !== 'waiting_permission' && chatState !== 'waiting_input' && chatState !== 'idle') return;

  // Done with no hook status left (it went stale): say Idle, as a stop event does.
  const detailedStatus = getDetailedStatus(agentId, chatState)
    ?? (chatState === 'idle' ? { state: 'idle' as const, message: 'Idle', timestamp: event.ts } : null);
  if (!detailedStatus) return;

  const key = `${detailedStatus.state}|${detailedStatus.message}|${detailedStatus.toolName ?? ''}`;
  // Only a full broadcast can deduplicate another full broadcast. After a scoped
  // push, even a return to the previous state must reach the original viewers.
  if (audience) lastChatStatusPush.delete(agentId);
  else {
    if (lastChatStatusPush.get(agentId) === key) return;
    lastChatStatusPush.set(agentId, key);
  }

  // agent:status is in the protocol already: the iOS app decodes it and only
  // updates a quick agent's run status from it, which stays 'running' here.
  const quick = trackedQuickAgents.get(agentId);
  broadcastAndBuffer('agent:status', {
    id: agentId,
    agentId,
    kind: quick ? 'quick' : 'durable',
    status: 'running',
    ...(quick ? { projectId: quick.projectId, parentAgentId: quick.parentAgentId } : {}),
    detailedStatus,
    lastActivityAt: noteAgentActivity(agentId, event.ts),
  }, undefined, audience);
}

/** Resolve the execution mode of an agent. */
export function getAgentExecutionMode(agentId: string): AgentExecutionMode {
  if (isChatAgent(agentId)) return 'chat';
  if (isHeadlessAgent(agentId)) return 'headless';
  return 'pty';
}

// ---------------------------------------------------------------------------
// Clipboard image forwarding
// ---------------------------------------------------------------------------

export { CLIPBOARD_IMAGE_MAX_BASE64 } from '../../shared/annex-binary-limits';

const CLIPBOARD_IMAGE_CLEANUP_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Save a pasted image and paste its path into the agent's terminal. Returns
 * the error to send back when the paste is refused or fails, else undefined.
 */
export function handleClipboardImage(agentId: string, base64: string, _mimeType: string): { code: string; message: string; op?: string; agentId?: string } | undefined {
  if (typeof base64 !== 'string' || base64.length > CLIPBOARD_IMAGE_MAX_BASE64) {
    return { code: 'too_large', message: 'clipboard:image data exceeds 10MB limit' };
  }
  // Chat agents have no terminal to paste a path into; they take images through
  // POST /api/v1/mobile/agents/:id/attachments and chat.send (#2453).
  if (isChatAgent(agentId)) {
    return { code: 'chat_agent_unsupported', message: 'Chat agents take images as chat attachments, not clipboard pastes' };
  }
  if (ptyManager.isStopping(agentId)) {
    // The process is exiting and would swallow the pasted path.
    return { code: 'agent_stopping', message: new AgentStoppingError(agentId).message };
  }
  const buffer = Buffer.from(base64, 'base64');
  // The bytes decide the type: the claimed mimeType is never trusted.
  const sniffed = sniffImage(buffer.subarray(0, 16));
  if (!sniffed) return { code: 'unsupported_image', message: 'Only PNG, JPEG, GIF or WebP images can be pasted' };
  const ext = sniffed === 'image/png' ? '.png'
    : sniffed === 'image/jpeg' ? '.jpg'
    : sniffed === 'image/gif' ? '.gif'
    : '.webp';
  const fileName = `clipboard-paste-${randomUUID().slice(0, 8)}${ext}`;
  const tmpDir = os.tmpdir();
  const filePath = path.join(tmpDir, fileName);

  try {
    fs.writeFileSync(filePath, buffer);

    // Schedule cleanup (30 minutes — long enough for the agent to read the file). Scheduled as soon
    // as the file exists, so a paste that fails after this doesn't leave it behind.
    setTimeout(() => {
      try { fs.unlinkSync(filePath); } catch (err) {
        appLog('core:annex', 'debug', 'Clipboard image cleanup failed (file may already be removed)', {
          meta: { filePath, error: err instanceof Error ? err.message : String(err) },
        });
      }
    }, CLIPBOARD_IMAGE_CLEANUP_MS);

    appLog('core:annex-server', 'info', 'clipboard:image — wrote temp file', {
      meta: { agentId, filePath, size: buffer.length },
    });

    // Inject the file path into the agent's PTY input using bracketed paste
    // so the terminal treats it as pasted content (same as Cmd+V text paste).
    ptyManager.write(agentId, `\x1b[200~${filePath}\x1b[201~`);
  } catch (err) {
    appLog('core:annex-server', 'error', 'clipboard:image — failed to write temp file', {
      meta: { agentId, error: err instanceof Error ? err.message : String(err) },
    });
    // The sender gets a fixed code (#5602), never the error text or anything of the image.
    const code = err instanceof AgentWorkClosedError ? err.code : 'internal_error';
    return { code, message: code, op: 'clipboard:image', agentId };
  }
}

// ---------------------------------------------------------------------------
// Quick agent tracking (Issue 6)
// ---------------------------------------------------------------------------

interface TrackedQuickAgent {
  id: string;
  name: string;
  kind: 'quick';
  status: string;
  prompt: string;
  model: string | null;
  orchestrator: string | null;
  freeAgentMode: boolean;
  parentAgentId: string | null;
  projectId: string;
  spawnedAt: number;
}

const trackedQuickAgents = new Map<string, TrackedQuickAgent>();
/** Only entries discovered from the local runtime catalog; service starts keep their existing lifecycle. */
const localQuickRuns = new Map<string, { run: QuickAgentRun; projectId: string; current(): boolean }>();
const localQuickProjectIds = new WeakMap<QuickAgentRun, string>();

function readLocalQuickProjects(): Promise<Awaited<ReturnType<typeof projectStore.list>>> | undefined {
  if (!localQuickRuns.size && ![...knownQuickAgents().values()].some((run) => run.owner.kind === 'user' && run.finishedAt === undefined)) return undefined;
  return projectStore.peekProjectsChecked({ strict: true }).then((inventory) => inventory.readable ? inventory.projects : []);
}

function reconcileLocalQuickAgents(projects: Awaited<ReturnType<typeof projectStore.list>>): void {
  const runs = knownQuickAgents();
  const admitted = (run: QuickAgentRun) => run.owner.kind === 'user' && run.finishedAt === undefined
    && projects.some((project) => project.path === run.projectPath)
    && quickRuntimeIsCurrent(run, agentRegistry.get(run.agentId));
  for (const [id, local] of localQuickRuns) {
    if (runs.get(id) !== local.run || !admitted(local.run) || !local.current()
      || !projects.some((project) => project.id === local.projectId && project.path === local.run.projectPath)) {
      untrackQuickAgent(id);
      localQuickRuns.delete(id);
    }
  }
  for (const run of runs.values()) {
    if (trackedQuickAgents.has(run.agentId) || !admitted(run)) continue;
    const project = projects.find((project) => project.path === run.projectPath)!;
    const originalProjectId = localQuickProjectIds.get(run);
    if (originalProjectId !== undefined && originalProjectId !== project.id) continue;
    const entry: TrackedQuickAgent = {
      id: run.agentId, name: run.name, kind: 'quick', status: 'running', prompt: '',
      model: run.display?.model ?? null, orchestrator: agentRegistry.get(run.agentId)!.orchestrator,
      freeAgentMode: agentRegistry.get(run.agentId)!.launchAccess?.freeAgentMode ?? false,
      parentAgentId: run.parentAgentId ?? null, projectId: project.id, spawnedAt: run.startedAt,
    };
    // A strict primary-inventory witness fences subsequent awaited lookups, without recovery or writes.
    let witness: ReturnType<typeof captureReadOnlyProjectWitness>;
    try { witness = captureReadOnlyProjectWitness(project); }
    catch { continue; /* telemetry-exempt: uncertain project identity cannot admit a local target. */ }
    localQuickProjectIds.set(run, project.id);
    localQuickRuns.set(run.agentId, { run, projectId: project.id, current: () => run.finishedAt === undefined
      && knownQuickAgents().get(run.agentId) === run && quickRuntimeIsCurrent(run, agentRegistry.get(run.agentId)) && witness.current() });
    setTrackedQuickAgent(run.agentId, entry);
  }
}

function localQuickTargetCheck(agentId: string): () => void {
  const local = localQuickRuns.get(agentId);
  return () => {
    if (local && (localQuickRuns.get(agentId) !== local || !local.current())) throw new MobileControlError('agent_not_found', 404);
  };
}

observeQuickAgentRuntimes(() => {
  if (wss && wss.clients.size > 0) broadcastSnapshotRefresh();
});
/** Pending removals of exited quick agents. Kept out of the entries because those are sent to phones, and a Timeout can't be serialized (#2639). */
const quickAgentCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Quick agents don't inherit a colour: the desktop always draws them gray. */
const QUICK_AGENT_COLOR = 'gray';

function cancelQuickAgentCleanup(agentId: string): void {
  clearTimeout(quickAgentCleanupTimers.get(agentId));
  quickAgentCleanupTimers.delete(agentId);
}

function setTrackedQuickAgent(agentId: string, entry: TrackedQuickAgent): void {
  cancelQuickAgentCleanup(agentId);
  trackedQuickAgents.set(agentId, entry);
  noteAgentActivity(agentId, entry.spawnedAt);
}

function untrackQuickAgent(agentId: string): void {
  cancelQuickAgentCleanup(agentId);
  trackedQuickAgents.delete(agentId);
}

// Quick agents started through the shared service (#2951): from here, and
// from Actions. Phones see them in the snapshot and get agent:spawned.
// Only while the server runs: its exit cleanup untracks them, and a stopped
// server would keep them as running forever.
observeQuickAgents({
  starting(entry) {
    if (!wss) return;
    localQuickRuns.delete(entry.id);
    setTrackedQuickAgent(entry.id, entry);
    broadcastAndBuffer('agent:spawned', quickAgentWireFields(entry));
  },
  failed(entry) {
    untrackQuickAgent(entry.id);
  },
});

/** What a tracked quick agent sends to controllers. Named, so a field added to the entry stays off the wire until it's listed here. */
function quickAgentWireFields(qa: TrackedQuickAgent) {
  return {
    id: qa.id,
    name: qa.name,
    kind: qa.kind,
    status: qa.status,
    prompt: qa.prompt,
    model: qa.model,
    orchestrator: qa.orchestrator,
    freeAgentMode: qa.freeAgentMode,
    parentAgentId: qa.parentAgentId,
    projectId: qa.projectId,
    spawnedAt: qa.spawnedAt,
  };
}

// ---------------------------------------------------------------------------
// Last activity per agent, so phones can sort by it
// ---------------------------------------------------------------------------

/** ms since epoch of each agent's latest chat event, status change, spawn or wake while the server runs. */
const agentLastActivity = new Map<string, number>();

/** Record activity (never moving the time backwards) and return the agent's latest. */
function noteAgentActivity(agentId: string, at: number = Date.now()): number {
  const latest = Math.max(at, agentLastActivity.get(agentId) ?? 0);
  agentLastActivity.set(agentId, latest);
  return latest;
}

/** Latest activity, else when the agent was created (0 if unknown). */
function lastActivityAt(agentId: string, createdAt?: string | number): number {
  const recorded = agentLastActivity.get(agentId);
  if (recorded !== undefined) return recorded;
  const created = typeof createdAt === 'number' ? createdAt : Date.parse(createdAt ?? '');
  return Number.isFinite(created) ? created : 0;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PIN_LENGTH = 6;
const PIN_PATTERN = /^\d{6}$/;

function generatePin(): string {
  return String(randomInt(0, 1_000_000)).padStart(PIN_LENGTH, '0');
}

function comparePins(providedPin: string, expectedPin: string): boolean {
  if (!PIN_PATTERN.test(providedPin) || !PIN_PATTERN.test(expectedPin)) {
    return false;
  }

  return timingSafeEqual(
    Buffer.from(providedPin, 'utf8'),
    Buffer.from(expectedPin, 'utf8'),
  );
}

// ---------------------------------------------------------------------------
// Peer authentication: every main-port request and WebSocket goes through here
// ---------------------------------------------------------------------------

type PeerAuthRefusal = AnnexAuthRefusal;
type PeerAuthResult = AnnexAuthResult;

/** What the authorizer reads: this machine's paired peers, persistent or session-only, and whether its network is on. */
const authorizerDeps: AnnexAuthorizerDeps = {
  findPeer: findPairedPeer,
  isSessionOnly: (fingerprint) => mobileSessionPeers.has(fingerprint),
  networkEnabled: () => annexSettings.networkEnabled(),
};

/**
 * The one check for a connection on the main port: the client certificate names
 * a paired controller, and is exactly the certificate pinned when it paired.
 * Entries from before pinning are refused (and kept, so Settings can show them).
 * The TLS socket supplies only what it verified; the authorizer decides (#3613).
 */
/** Metadata is accepted only after the caller's identity AND current pin were authorized. */
function rememberAuthenticatedClient(fingerprint: string, pin: string, info: AnnexClientInfo | null | undefined): void {
  if (info === undefined) return;
  const session = mobileSessionPeers.get(fingerprint);
  if (session?.tlsCertificateFingerprint === pin) {
    const client = parseAnnexClientInfo(info);
    if (client) session.client = client;
    else delete session.client;
    return;
  }
  annexPeers.recordClientInfo(fingerprint, pin, info);
}
function rememberClientHeader(req: http.IncomingMessage, fingerprint: string, pin: string): void {
  if (req.headers[ANNEX_CLIENT_HEADER] !== undefined) rememberAuthenticatedClient(fingerprint, pin, parseAnnexClientHeader(req.headers[ANNEX_CLIENT_HEADER]));
}
function serverClientHeader(res: Pick<http.ServerResponse, 'setHeader'>): void {
  res.setHeader(ANNEX_SERVER_HEADER, serializeAnnexClientHeader(localAnnexClientInfo())!);
}

function authenticatePeer(socket: unknown): PeerAuthResult {
  const caller = directCaller(socket);
  if (!caller) return refuse(401, 'unauthorized');
  const result = authorize(caller, authorizerDeps);
  if (result.ok) awaitingFirstConnection.delete(caller.fingerprint);
  return result;
}

/** What a TLS socket on the main port verified: its identity and certificate. Null without TLS or an identity. */
function directCaller(socket: unknown): AnnexCaller | null {
  if (!tlsServer || !(socket instanceof tls.TLSSocket) || !socket.encrypted) return null;
  const fingerprint = annexTls.extractPeerFingerprint(socket);
  if (!fingerprint) return null;
  return { fingerprint, pin: annexTls.extractPeerCertificateFingerprint(socket), via: 'direct' };
}

/**
 * Whether a direct request authorized as `principal` still is: the server is up,
 * the socket still presents that identity and certificate, and the authorizer
 * still allows the principal now. Removal, a new pin or a role change while the
 * request was in flight are refused.
 */
function reauthorizeDirect(socket: unknown, principal: AnnexPrincipal): PeerAuthResult {
  const caller = directCaller(socket);
  if (!caller) return refuse(401, 'unauthorized');
  // Identity is fixed for the request: a renegotiated certificate never switches who is asking.
  if (caller.fingerprint !== principal.fingerprint || caller.pin !== principal.pin) return refuse(401, 'peer_not_paired', principal.fingerprint);
  return reauthorize(principal, authorizerDeps);
}

function logRefusedPeer(surface: 'rest' | 'ws', refusal: PeerAuthRefusal, remoteAddress: string | undefined): void {
  const peer = refusal.fingerprint ? findPairedPeer(refusal.fingerprint) : undefined;
  if (refusal.error === 'needs_pairing' && refusal.fingerprint) {
    if (loggedRefusals.has(refusal.fingerprint)) return;
    loggedRefusals.add(refusal.fingerprint);
    appLog('core:annex', 'warn', `Refused ${peer?.alias ?? 'a paired device'}: its pairing is from an older version of Clubhouse and needs to be done again`, {
      meta: { surface, fingerprint: refusal.fingerprint, remoteAddress },
    });
    return;
  }
  appLog('core:annex', 'warn', 'Refused a connection that is not a paired controller', {
    meta: {
      surface, error: refusal.error, fingerprint: refusal.fingerprint ?? 'none', remoteAddress,
      reason: !refusal.fingerprint ? 'no-identity' : !peer ? membership.unknownPeerReason(refusal.fingerprint)
        : peer.networkPending ? 'membership-unconfirmed' : refusal.error === 'peer_not_paired' ? 'certificate-mismatch' : refusal.error,
    },
  });
}

// ---------------------------------------------------------------------------
// PIN lifecycle: one use, ten minutes
// ---------------------------------------------------------------------------

function prunePins(now = Date.now()): void {
  for (let i = spentPins.length - 1; i >= 0; i--) if (spentPins[i].expiresAt <= now) spentPins.splice(i, 1);
  for (let i = expiredPins.length - 1; i >= 0; i--) if (expiredPins[i].until <= now) expiredPins.splice(i, 1);
}

/** A new PIN. The old one, unless it was used, is remembered as expired for a while. */
function rotatePin(reason: 'start' | 'used' | 'expired' | 'regenerated' | 'exposed', broadcast = true): void {
  const now = Date.now();
  prunePins(now);
  // A PIN sent in the clear is simply gone: a later try with it reads as wrong, like any other.
  if (currentPin && (reason === 'expired' || reason === 'regenerated')) expiredPins.push({ pin: currentPin, until: now + PIN_TTL_MS });
  currentPin = generatePin();
  currentPinIssuedAt = now;
  if (pinRotationTimer) clearTimeout(pinRotationTimer);
  pinRotationTimer = null;
  // The harness switch keeps one printed PIN usable for its whole run.
  if (!pinReusable) {
    pinRotationTimer = setTimeout(() => {
      pinRotationTimer = null;
      if (!pairingServer && !tlsServer) return;
      rotatePin('expired');
    }, PIN_TTL_MS);
    pinRotationTimer.unref?.();
  }
  if (reason === 'exposed') appLog('core:annex', 'warn', 'Pairing PIN replaced after it was sent without TLS');
  if (broadcast) broadcastToAllWindows(IPC.ANNEX.STATUS_CHANGED, getStatus());
}

type PinCheck =
  | { kind: 'current' }
  | { kind: 'spent'; spent: SpentPin }
  | { kind: 'expired' }
  | { kind: 'wrong' };

function checkPin(pin: string, now = Date.now()): PinCheck {
  prunePins(now);
  if (comparePins(pin, currentPin)) {
    if (pinReusable || now - currentPinIssuedAt < PIN_TTL_MS) return { kind: 'current' };
    return { kind: 'expired' };
  }
  const spent = spentPins.find((entry) => comparePins(pin, entry.pin));
  if (spent) return { kind: 'spent', spent };
  if (expiredPins.some((entry) => comparePins(pin, entry.pin))) return { kind: 'expired' };
  return { kind: 'wrong' };
}

/** Drop peers paired by PIN that never connected within FIRST_CONNECTION_GRACE_MS of pairing: the answer to their pairing was lost. */
function dropUnconnectedPeers(now = Date.now()): void {
  for (const [fingerprint, deadline] of awaitingFirstConnection) {
    if (deadline > now) continue;
    awaitingFirstConnection.delete(fingerprint);
    mobileSessionPeers.delete(fingerprint);
    devicesChanged();
    // A member's join already went to the network when it paired: its removal goes too, so no member brings it back (#3106).
    try {
      membership.noteLocalRemoval(fingerprint);
    } catch (err) { // telemetry-exempt: logged; the pairing is kept for the person to remove
      // Its certificate couldn't be recorded: the pairing stays, for the person to remove.
      appLog('core:annex', 'warn', 'Kept a pairing that never connected', { meta: { fingerprint, error: err instanceof Error ? err.message : String(err) } });
      continue;
    }
    if (annexPeers.removePeer(fingerprint)) {
      appLog('core:annex', 'info', 'Removed a pairing that never connected', { meta: { fingerprint } });
      broadcastToAllWindows(IPC.ANNEX.PEERS_CHANGED, annexPeers.listPeersForDisplay());
    }
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
}

const MAX_BODY_SIZE = 1024 * 1024; // 1 MB

/** How much of a refused upload is discarded, and for how long, so the client gets to read its answer. */
const OVERSIZED_BODY_DRAIN_BYTES = 16 * 1024 * 1024;
const OVERSIZED_BODY_DRAIN_MS = 10_000;

/**
 * Answers a request whose upload won't be read, such as a body over its limit.
 * Ending the response closes the socket, and closing on unread upload bytes can
 * reset the connection and lose the answer, so the answer goes out now and the
 * response ends once the upload is over or a bound is hit.
 */
function sendJsonAndDrain(req: http.IncomingMessage, res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json), Connection: 'close' });
  res.write(json);
  if (req.readableEnded || req.destroyed) { res.end(); return; }
  let discarded = 0;
  const finish = () => {
    clearTimeout(timer);
    req.off('data', discard);
    req.off('end', finish);
    req.off('close', finish);
    res.end();
  };
  const discard = (chunk: Buffer) => {
    discarded += chunk.length;
    if (discarded > OVERSIZED_BODY_DRAIN_BYTES) finish();
  };
  const timer = setTimeout(finish, OVERSIZED_BODY_DRAIN_MS);
  req.on('data', discard);
  req.on('end', finish);
  req.on('close', finish);
  req.resume();
}

function isBodyTooLarge(err: unknown): boolean {
  return err instanceof MobileUploadError && err.code === 'too_large';
}

/** A body over the 1 MB cap: drained, then answered with a 413 the client can read. Never its content. */
function refuseOversizedBody(req: http.IncomingMessage, res: http.ServerResponse, maxBytes = MAX_BODY_SIZE): void {
  appLog('core:annex', 'warn', 'Annex request body too large', { meta: { method: req.method, path: req.url?.split('?')[0], maxBytes } });
  sendJsonAndDrain(req, res, 413, { error: 'too_large', maxBytes });
}

/** The request body as text, at most MAX_BODY_SIZE bytes; over that it rejects with a `too_large` MobileUploadError. */
function readBody(req: http.IncomingMessage, maxBytes = MAX_BODY_SIZE): Promise<string> {
  return readCappedBody(req, maxBytes).then((body) => body.toString());
}

function parseJsonBody(raw: string): Record<string, unknown> | null {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readJsonBody(
  ctx: AnnexRouteContext,
  handler: (body: Record<string, unknown>) => void | Promise<void>,
  maxBytes = MAX_BODY_SIZE,
): void {
  const { req, res } = ctx;
  const operation = (async () => {
    let raw: string;
    try {
      raw = await readBody(req, maxBytes);
    } catch (err) {
      if (isBodyTooLarge(err) && !res.headersSent && !res.destroyed && !res.writableEnded) { refuseOversizedBody(req, res, maxBytes); return; }
      appLog('core:annex', 'error', 'readBody failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      sendJson(res, 400, { error: 'invalid_body' });
      return;
    }
    // The body can arrive long after the headers were checked: act only if the peer is still paired now.
    const recheck = ctx.reauthorize();
    if (isRefusal(recheck)) {
      logRefusedPeer('rest', recheck, req.socket.remoteAddress);
      sendJson(res, recheck.status, { error: recheck.error, message: recheck.message });
      return;
    }
    const body = parseJsonBody(raw);
    if (!body) {
      sendJson(res, 400, { error: 'invalid_json' });
      return;
    }
    await handler(body);
  })().catch((err) => failRouteRequest(ctx, err));
  // The handler's work can outlast its response (a response cut off at a deadline): a reverse request's slot waits for it.
  ctx.trackOperation?.(operation);
}

/** The selected theme, with the renderer's synced colors for plugin and custom themes. */
function getAnnexTheme(): AnnexTheme {
  return resolveAnnexTheme(themeService.getSettings().themeId, getActiveTheme(), THEMES);
}

/** The snapshot's `theme`: the colors plus, additively, `gradients` when the theme has any. */
function getThemeColors(): ThemeColors & { gradients?: ThemeGradients } {
  const { colors, gradients } = getAnnexTheme();
  return { ...colors, ...(gradients ? { gradients } : {}) };
}

function getTerminalColors(): import('../../shared/types').TerminalColors {
  return getAnnexTheme().terminal;
}

function getOrchestratorsMap(): Record<string, { displayName: string; shortName: string; badge?: string }> {
  const result: Record<string, { displayName: string; shortName: string; badge?: string }> = {};
  for (const o of getAvailableOrchestrators()) {
    result[o.id] = { displayName: o.displayName, shortName: o.shortName, badge: o.badge };
  }
  return result;
}

// ---------------------------------------------------------------------------
// Agent mapping (Issue 1 — defaults + runtime status)
// ---------------------------------------------------------------------------

/**
 * One project's pins, inactive mark and activity for a phone (#2458). `idle` is
 * the desktop's rule, so the phone doesn't re-implement it; the desktop's own
 * selection exemption doesn't apply to a phone.
 */
function projectStateEntry(projectId: string, runningIds: ReadonlySet<string>, now = Date.now()) {
  const state = getProjectState();
  return {
    lastActivityAt: state.projectActivity[projectId] ?? null,
    pinned: state.pinnedProjectIds.includes(projectId),
    inactive: state.inactiveProjectIds.includes(projectId),
    idle: isProjectIdle(projectId, {
      activity: state.projectActivity, pinnedIds: state.pinnedProjectIds, inactiveIds: state.inactiveProjectIds,
      runningIds, activeProjectId: null, idleDays: state.idleDays, now,
    }),
    // Pinned and inactive are its linked group's, shared by every copy.
    ...(isLinkedProject(projectId) && { linked: true as const }),
  };
}

/** The snapshot's `projectState` and `idleDays`, or nothing before the state has moved into main. */
function projectStateSnapshot(projectIds: string[], agents: Record<string, unknown[]>, quickAgents: Record<string, unknown[]>) {
  if (!isProjectStateReady()) return {};
  // Running as the sidebar counts it: a project with an agent whose status is running.
  const runningIds = new Set(projectIds.filter((id) => [...(agents[id] ?? []), ...(quickAgents[id] ?? [])]
    .some((a) => (a as { status?: string }).status === 'running')));
  const now = Date.now();
  return {
    projectState: Object.fromEntries(projectIds.map((id) => [id, projectStateEntry(id, runningIds, now)])),
    idleDays: getProjectState().idleDays,
  };
}

// Pins, marks or activity changed on the desktop or from a phone: tell connected phones.
onProjectStateChange(() => {
  if (wss && wss.clients.size > 0) broadcastSnapshotRefresh();
});

/**
 * One entry of the start page's "Finished, waiting on you" list for a phone
 * (#2467). No paths, transcripts or stderr: only what the list shows.
 */
function finishedQuickAgentEntry(r: CompletedQuickAgent) {
  return {
    agentId: r.id,
    name: r.name,
    prompt: r.mission,
    summary: r.summary,
    exitCode: r.exitCode,
    finishedAt: r.completedAt,
    ...(r.parentAgentId && { parentAgentId: r.parentAgentId }),
    ...(r.cancelled && { cancelled: true }),
  };
}

function finishedQuickAgentList(projectId: string, all = getFinishedQuickAgents()) {
  return (all[projectId] ?? []).map(finishedQuickAgentEntry);
}

/** The snapshot's `finishedQuickAgents`, every project newest first, or nothing before the lists have moved into main. */
function finishedQuickAgentsSnapshot(projectIds: string[]) {
  if (!isFinishedQuickAgentsReady()) return {};
  const all = getFinishedQuickAgents();
  return { finishedQuickAgents: Object.fromEntries(projectIds.map((id) => [id, finishedQuickAgentList(id, all)])) };
}

// A quick agent finished, or one was dismissed, on the desktop or from a phone: tell connected phones.
onFinishedQuickAgentsChange(() => {
  if (wss && wss.clients.size > 0) broadcastSnapshotRefresh();
});

type DurableConfigs = Awaited<ReturnType<typeof agentConfig.listDurable>>;

/** Each agent's orchestration policy for the catalog (#2228); none when it can't be read, so the list still loads. */
async function catalogOrchestration(projectPath: string, durables: DurableConfigs) {
  try {
    return await resolveOrchestrationPolicies(projectPath, durables);
  } catch (err) {
    appLog('core:annex', 'warn', 'Could not resolve orchestration policies for the mobile catalog', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
    return new Map<string, never>();
  }
}

/** The Dispatcher can't start while it is off, though its history can still be read. */
function isDispatcherOffForStart(agentId: string): boolean {
  const state = getDispatcherState();
  return state.chatAgentId === agentId && !state.enabled;
}

/** The Dispatcher as the snapshot, dispatcher:changed and the capabilities carry it: the same shape in all three. */
function dispatcherAgentView(config: DurableConfigs[number]) {
  return { ...mapDurableAgent(config, DISPATCHER_PROJECT_ID, undefined, dispatcherProject().path), isDispatcher: true as const };
}

function mapDurableAgent(d: DurableConfigs[number], projectId: string, policies?: Awaited<ReturnType<typeof catalogOrchestration>>, projectPath?: string) {
  const agentId = d.id;
  const isRunning = isAgentRunning(agentId);
  const status = agentDisplayState(d, isRunning).status;

  return {
    id: d.id,
    projectId,
    name: d.name,
    kind: 'durable' as const,
    color: d.color,
    /** The agent's emoji avatar, which the desktop draws in place of initials when set. */
    emoji: d.emoji || null,
    branch: d.branch || null,
    model: d.model || null,
    orchestrator: d.orchestrator || null,
    freeAgentMode: d.freeAgentMode ?? false,
    /** The saved Access level it starts at (#3207); `freeAgentMode` is its legacy on/off. */
    access: agentAccess(d, projectPath),
    icon: d.icon || null,
    status,
    ...(d.lastSleep ? { lastSleep: d.lastSleep } : {}),
    detailedStatus: isRunning ? getDetailedStatus(agentId) : null,
    executionMode: isRunning ? getAgentExecutionMode(agentId) : null,
    ...(getProviderRecovery(agentId) && { providerRecovery: getProviderRecovery(agentId) }),
    /** There's a CLI session to resume, so a controller's default Wake can ask for one. */
    hasSession: !!d.lastSessionId,
    /** Whether its CLI's own session transcripts can be read (the sessions and transcript routes). Absent when not known. */
    ...(providerSessionHistory(d.orchestrator) && { sessionHistory: providerSessionHistory(d.orchestrator) }),
    lastActivityAt: lastActivityAt(agentId, d.createdAt),
    /** The agent that started it, so a controller can tell a helper. Absent on a top-level agent. */
    ...(d.parentAgentId && { parentAgentId: d.parentAgentId }),
    /** What a helper's start decided, in codes (#2671). Details are in its settings. */
    ...(d.routing && { routing: minimalRouting(d.routing) }),
    /** The Orchestration card's policy; agent.update's `orchestration` changes it. */
    ...(policies?.has(agentId) && { orchestration: mobileOrchestration(policies.get(agentId)!) }),
  };
}

// ---------------------------------------------------------------------------
// Snapshot (Issues 1, 3, 6, 8)
// ---------------------------------------------------------------------------

interface SnapshotIconStats {
  iconCount: number;
  iconBytes: number;
  iconsLeftOut: number;
}

/** An icon as a phone that fetches them sees it: what to ask for and what will come. */
type IconRef = Pick<IconImage, 'version' | 'type' | 'bytes' | 'width' | 'height'>;

interface IconRefs {
  agents: Record<string, IconRef>;
  projects: Record<string, IconRef>;
}

interface BuiltSnapshot {
  payload: { projects: unknown[]; agents: Record<string, unknown[]>; [field: string]: unknown };
  icons: SnapshotIconStats;
  iconRefs: IconRefs;
  observations?: Map<WebSocket, { states: Record<string, RemoteAgentState>; current: () => boolean }>;
}

/**
 * A snapshot's reads get this long, then count as a failure. Everyone waiting on a
 * build waits on all of it. `snapshot_failed` is what starts a phone's 30 second grace,
 * after which it reconnects, so a phone waiting on a hung build has about 45 seconds
 * from connecting. The reads can't be cancelled: whatever they return later is ignored.
 */
const SNAPSHOT_BUILD_TIMEOUT_MS = 15_000;
/** Reads given up on and still running. While there's one, no more start, so retries can't pile up behind a hung disk. */
const abandonedSnapshotReads = new Set<Promise<unknown>>();

/** A snapshot's disk reads. */
async function readSnapshotSources(): Promise<SnapshotSources> {
  const startMs = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (abandonedSnapshotReads.size > 0) throw new Error('snapshot_build_stuck');
    const generation = refreshGeneration;
    const read = readSnapshotSourcesData();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // The server stopped since this began, so it says nothing about the one running now.
        if (generation === refreshGeneration) abandonedSnapshotReads.add(read);
        const done = () => { abandonedSnapshotReads.delete(read); };
        read.then(done, done);
        reject(new Error('snapshot_build_timeout'));
      }, SNAPSHOT_BUILD_TIMEOUT_MS);
      timer.unref?.();
    });
    return await Promise.race([read, timeout]);
  } catch (err) {
    recordSnapshotFailure('build_failed');
    throw err;
  } finally {
    clearTimeout(timer);
    recordSnapshotBuild(startMs);
  }
}

let lastIconBudgetWarning = '';

/**
 * The snapshot's icons, as thumbnails, up to SNAPSHOT_ICONS_MAX_BYTES. Past that
 * an icon is left out and a phone uses the icon routes or initials. The Dispatcher
 * comes first, then projects, then agents, in a set order, so the same icons stay
 * from one snapshot to the next.
 */
async function buildSnapshotIcons(
  projects: Project[],
  durablesByProject: Record<string, DurableConfigs>,
  dispatcher?: DurableConfigs[number],
): Promise<{ projectIcons: Record<string, string>; agentIcons: Record<string, string>; stats: SnapshotIconStats; iconRefs?: IconRefs }> {
  const projectIcons: Record<string, string> = {};
  const agentIcons: Record<string, string> = {};
  const iconRefs: IconRefs = { agents: {}, projects: {} };
  const agentIcon = (d: DurableConfigs[number]) => ({ into: agentIcons, refs: iconRefs.agents, id: d.id, locate: () => agentConfig.agentIconFilePath(d.icon!) });
  const wanted = [
    ...(dispatcher?.icon ? [agentIcon(dispatcher)] : []),
    ...projects.filter((p) => p.icon).map((p) => ({ into: projectIcons, refs: iconRefs.projects, id: p.id, locate: () => projectStore.iconFilePath(p.icon!) })),
    ...projects.flatMap((p) => durablesByProject[p.id] ?? []).filter((d) => d.icon).map(agentIcon),
  ];
  const images = await Promise.all(wanted.map(async ({ locate }) => {
    const filePath = await locate();
    return filePath ? readIconImage(filePath) : null;
  }));

  let includedBytes = 0;
  let leftOutCount = 0;
  let leftOutBytes = 0;
  images.forEach((image, i) => {
    if (!image || image === ICON_TEMPORARILY_UNAVAILABLE) return;
    const { dataUrl, ...ref } = image;
    // A ref has no budget: it's a few fields, and the phone decides when to fetch.
    wanted[i].refs[wanted[i].id] = ref;
    if (includedBytes + dataUrl.length > SNAPSHOT_ICONS_MAX_BYTES) {
      leftOutCount++;
      leftOutBytes += dataUrl.length;
      return;
    }
    includedBytes += dataUrl.length;
    wanted[i].into[wanted[i].id] = dataUrl;
  });

  // Snapshots rebuild often: say it once, and again only when it changes.
  const warning = leftOutCount > 0 ? `${leftOutCount}:${leftOutBytes}:${includedBytes}` : '';
  if (warning && warning !== lastIconBudgetWarning) {
    appLog('core:annex', 'warn', 'Snapshot left out icons to stay within its budget', {
      meta: { leftOutCount, leftOutBytes, includedBytes, budgetBytes: SNAPSHOT_ICONS_MAX_BYTES },
    });
  }
  lastIconBudgetWarning = warning;
  const iconsUnknown = images.includes(ICON_TEMPORARILY_UNAVAILABLE);
  noteSnapshotIconsUnknown(iconsUnknown);
  return {
    projectIcons,
    agentIcons,
    // Present means complete, and no entry means removed. So with an icon whose answer isn't known, say nothing.
    ...(iconsUnknown ? {} : { iconRefs }),
    stats: { iconCount: Object.keys(projectIcons).length + Object.keys(agentIcons).length, iconBytes: includedBytes, iconsLeftOut: leftOutCount },
  };
}

type CanvasStateWire = { canvases: unknown[]; activeCanvasId: string; wireDefinitions?: unknown[] };

/** A project's canvases and wires, or the app's with no path. Null when there are none or they can't be read. */
async function readCanvasState(projectPath?: string): Promise<CanvasStateWire | null> {
  const where = projectPath ? { scope: 'project-local' as const, projectPath } : { scope: 'global' as const };
  try {
    const [canvases, activeId, wires] = await Promise.all(['canvas-instances', 'canvas-active-id', 'canvas-wires'].map((key) => (
      readPluginStorageKey({ pluginId: 'canvas', key, ...where })
    )));
    if (!canvases || !Array.isArray(canvases) || canvases.length === 0) return null;
    return {
      canvases,
      activeCanvasId: (activeId as string) || (canvases[0] as any)?.id || '',
      ...(wires && Array.isArray(wires) && wires.length > 0 ? { wireDefinitions: wires } : {}),
    };
  } catch {
    // Canvas data not available — skip
    return null;
  }
}

type SnapshotSources = Awaited<ReturnType<typeof readSnapshotSourcesData>>;

/** Everything that needs awaiting. Live state comes after, in assembleSnapshot. */
async function readSnapshotSourcesData() {
  // Sample before list(), which may recover a corrupt primary from a backup.
  const localRead = readLocalQuickProjects();
  const localQuickProjects = localRead ? await localRead : [];
  const projects = await projectStore.list();
  try { await hydrateProjectLinks(); }
  catch (error) { // telemetry-exempt: optional link state must not prevent the phone catalog from loading
    appLog('core:annex', 'warn', 'Project links could not be hydrated for a snapshot', { meta: { error: error instanceof Error ? error.message : String(error) } });
  }
  const durablesByProject: Record<string, DurableConfigs> = {};
  const policiesByProject: Record<string, Awaited<ReturnType<typeof catalogOrchestration>>> = {};

  // Fetch agents per project in parallel
  await Promise.all(projects.map(async (proj) => {
    // Disposed helpers (#2224) and controller helpers (#4749) are never exposed in regular Annex project lists.
    const durables = (await agentConfig.listDurable(proj.path)).filter((d) => !isDisposedAgent(d) && !d.controllerHelper);
    durablesByProject[proj.id] = durables;
    policiesByProject[proj.id] = await catalogOrchestration(proj.path, durables);
  }));

  const iconSet = await buildSnapshotIcons(projects, durablesByProject, dispatcherRecord() ?? undefined);
  // Each project's git remote as a key, so another machine can suggest linking the same project (#3066).
  // Never wait on git. Changed keys request a later snapshot through the coalesced refresh path.
  const repoKeys = cachedRepoKeys(projects, Date.now(), broadcastSnapshotRefresh);

  // Read per-project canvas state in parallel (including wires)
  const canvasState: Record<string, CanvasStateWire> = {};
  await Promise.all(projects.map(async (proj) => {
    const state = await readCanvasState(proj.path);
    if (state) canvasState[proj.id] = state;
  }));

  // Read app-level (global scope) canvas state (including wires)
  const appCanvasState = await readCanvasState();

  // Read group project data
  const groupProjects = await groupProjectRegistry.list();
  let groupProjectActions: import('../../shared/actions/view').RemoteGroupAction[] = [];
  const networkGroups = groupProjects.filter((gp) => gp.scope?.reach === 'network' && groupProjectHost.isThisMachine(gp.host));
  if (networkGroups.length) {
    const actionService = await import('./actions');
    if (actionService.actionsReady()) {
      const { groupActionSummaries } = await import('./actions/group-snapshot');
      groupProjectActions = groupActionSummaries(networkGroups, actionService.listActions(), (gp) => groupProjectHost.isThisMachine(gp.host));
    }
  }
  const bulletinDigests: Record<string, unknown[]> = {};
  await Promise.all(groupProjects.map(async (gp) => {
    try {
      bulletinDigests[gp.id] = await groupProjectHost.readDigest(gp.id);
    } catch {
      // Bulletin not available — skip
    }
  }));

  return { projects, localQuickProjects, durablesByProject, policiesByProject, iconSet, canvasState, appCanvasState, groupProjects, groupProjectActions, bulletinDigests, repoKeys };
}

/**
 * The snapshot, from its disk reads and today's live state. All in one tick, and a
 * caller sends it in that tick too, so `lastSeq` and every live field describe the
 * same moment. An agent that starts during the reads shows as running, rather than
 * a refresh overwriting that with a newer cursor. What came from disk can lag, but
 * what changes it asks for another refresh, which follows this one.
 */
/** Optional display preferences cannot take down a phone's whole snapshot. */
function snapshotProjectLinks(): ReturnType<typeof mobileProjectLinks> {
  try { return mobileProjectLinks(); }
  catch (error) { // telemetry-exempt: the snapshot remains usable without unreadable display links
    appLog('core:annex', 'warn', 'Project links could not be published', { meta: { error: error instanceof Error ? error.message : String(error) } });
    return { projectLinks: [] };
  }
}

function assembleSnapshot(sources: SnapshotSources): BuiltSnapshot {
  const { projects, durablesByProject, policiesByProject, iconSet, canvasState, appCanvasState, groupProjects, groupProjectActions, bulletinDigests, repoKeys } = sources;
  reconcileLocalQuickAgents(sources.localQuickProjects.filter((local) => projects.some((project) => project.id === local.id && project.path === local.path)));
  const { projectIcons, agentIcons, stats: icons, iconRefs } = iconSet;
  const agents: Record<string, unknown[]> = {};
  const quickAgents: Record<string, unknown[]> = {};
  for (const proj of projects) {
    for (const durable of durablesByProject[proj.id]) observationProjectPaths.set(durable.id, proj.path);
    agents[proj.id] = durablesByProject[proj.id].map((d) => mapDurableAgent(d, proj.id, policiesByProject[proj.id], proj.path));
    quickAgents[proj.id] = [];
  }

  // Add tracked quick agents to their project buckets
  for (const qa of trackedQuickAgents.values()) {
    if (!quickAgents[qa.projectId]) {
      quickAgents[qa.projectId] = [];
    }
    quickAgents[qa.projectId].push({
      ...quickAgentWireFields(qa),
      color: QUICK_AGENT_COLOR,
      detailedStatus: getDetailedStatus(qa.id),
      lastActivityAt: lastActivityAt(qa.id, qa.spawnedAt),
    });
  }

  // The Dispatcher (#2533): in no project, so on its own. Its record stays listed while it is off, so history isn't lost.
  const record = dispatcherRecord();
  const dispatcherAgent = record ? dispatcherAgentView(record) : null;

  // Build agents metadata (execution modes, detailed statuses)
  const agentsMeta: Record<string, { executionMode: string | null; detailedStatus: AgentDetailedStatus | null }> = {};
  for (const projectAgents of [...Object.values(agents), ...(dispatcherAgent ? [[dispatcherAgent]] : [])]) {
    for (const agent of projectAgents as Array<{ id: string; status: string; executionMode: string | null }>) {
      if (agent.status === 'running') {
        agentsMeta[agent.id] = {
          executionMode: agent.executionMode,
          detailedStatus: getDetailedStatus(agent.id),
        };
      }
    }
  }

  // Collect installed plugin summaries for remote plugin matching
  const plugins = pluginManifestRegistry.listAllManifests().map((m) => ({
    id: m.id,
    name: m.name,
    version: m.version,
    scope: m.scope,
    contributes: m.contributes,
    annexEnabled: (m.permissions ?? []).includes('annex'),
  }));

  // Read group project members from binding manager
  const groupProjectMembers: Record<string, Array<{ agentId: string; agentName: string; status: string; runtimeStatus?: import('../../shared/group-project-roster').RosterStatus; lastSeen?: string }>> = {};
  try {
    const allBindings = bindingManager.getAllBindings();
    for (const gp of groupProjects) {
      const members = allBindings
        .filter(b => b.targetKind === 'group-project' && b.targetId === gp.id)
        .map(b => ({
          agentId: b.agentId,
          agentName: b.agentName || b.agentId,
          runtimeStatus: localMemberObservation(b.agentId).status,
          lastSeen: new Date().toISOString(),
          status: isAgentRunning(b.agentId) ? 'connected' : 'sleeping',
        }));
      if (members.length > 0) {
        groupProjectMembers[gp.id] = members;
      }
    }
  } catch {
    // Binding manager not available — skip
  }

  return { icons, iconRefs, payload: {
    protocolVersion: ANNEX_PROTOCOL_VERSION,
    snapshotVersions: SNAPSHOT_VERSIONS,
    agentRunStateVersion: 1,
    // Which machine this is (#3063): its agents' addresses are `<agentId>@<fingerprint>`.
    ...thisMachine(),
    projects: projects.map((p) => (repoKeys?.[p.id] ? { ...p, repoKey: repoKeys[p.id] } : p)),
    agents,
    quickAgents,
    agentsMeta,
    theme: getThemeColors(),
    terminalColors: getTerminalColors(),
    orchestrators: getOrchestratorsMap(),
    pendingPermissions: permissionQueue.listPending().map((pending) => ({ ...pending, remainingMs: Math.max(0, pending.createdAt + pending.timeoutMs - Date.now()), ...boundToolInput(pending.toolInput) })),
    // Helper starts and disposes waiting on the user (#159); gated by capabilities.helperRequests.
    helperRequests: buildMobileHelperRequests(projects, durablesByProject),
    ...snapshotProjectLinks(),
    // Clubhouse permission requests waiting on the user (#3205); gated by capabilities.grantRequests.
    grantRequests: buildMobileGrantRequests(grantRequestPlaces(projects)),
    appUpdate: getAppUpdateStatus(),
    // Moves when presets or a cell's state change, so an open or cached page knows to refetch (#2671).
    helperRoutingRevision: helperRoutingRevision(),
    lastSeq: eventReplay.getLastSeq(),
    plugins,
    projectIcons,
    ...projectStateSnapshot(projects.map((p) => p.id), agents, quickAgents),
    ...finishedQuickAgentsSnapshot(projects.map((p) => p.id)),
    agentIcons,
    canvasState,
    appCanvasState,
    sessionPaused,
    groupProjects,
    ...(groupProjectActions.length > 0 && { groupProjectActions }),
    bulletinDigests,
    groupProjectMembers,
    ptyHost: annexPtyHost(process.platform, detectWindowsPty()),
    // Null until the Dispatcher exists; its agent is the agents[projectId][] shape plus isDispatcher.
    dispatcher: dispatcherAgent
      ? { ...dispatcherSnapshotFlags(), projectId: DISPATCHER_PROJECT_ID, ...dispatcherOffFields(getDispatcherState(), dispatcherAgentView), agent: dispatcherAgent }
      : null,
    // Other computers' Dispatchers (#3349), read-only; `dispatcher:presence` sends it again on a change.
    dispatcherPresence: getDispatcherPresence(),
  } };
}

// ---------------------------------------------------------------------------
// WebSocket broadcast with replay buffer (Issue 8)
// ---------------------------------------------------------------------------

/** Telemetry: open clients by kind (mTLS controllers are desktop, bearer clients mobile). */
function reportClientCounts(): void {
  const counts = { desktop: 0, mobile: 0, unknown: 0 };
  for (const client of wss?.clients ?? []) {
    if (client.readyState === WebSocket.OPEN) counts[clientKindOf(client)]++;
  }
  recordClients(counts.desktop, counts.mobile, counts.unknown);
  devicesChanged();
  // Who's online changed: member phones hear it (#3062).
  if (annexSettings.networkEnabled()) pushNetworkToPhones();
}

/** What a socket said it was at connect, for metrics only. It's unverified, so nothing else may read it. */
const wsClientKinds = new WeakMap<WebSocket, 'desktop' | 'mobile'>();

/**
 * Metrics only: its `client` param, or else its telemetry hello. Auth can't say, because a
 * phone and a desktop controller both use pinned mTLS, so anything else is counted as unknown.
 */
function clientKindOf(ws: WebSocket): 'desktop' | 'mobile' | 'unknown' {
  const said = wsClientKinds.get(ws);
  if (said) return said;
  const service = wsTelemetryPeerServices.get(ws);
  if (service === 'clubhouse-go') return 'mobile';
  return service === 'clubhouse' ? 'desktop' : 'unknown';
}

/** A frame this size is worth knowing about: a phone can't take one over MOBILE_WS_FRAME_MAX_BYTES. */
const LARGE_FRAME_LOG_BYTES = 4 * 1024 * 1024;
/** Writes to the project list come in bursts, as saving an image takes more than one. */
const PROJECTS_CHANGED_DEBOUNCE_MS = 150;
const LARGE_FRAME_LOG_INTERVAL_MS = 60_000;
const lastLargeFrameLog = new Map<string, number>();

/** Logs a large frame's type and size, never its contents, at most once a minute for each type. */
function noteFrameSize(data: string, type?: string): void {
  // A character is at most three UTF-8 bytes, so most frames skip the count.
  if (data.length * 3 < LARGE_FRAME_LOG_BYTES) return;
  const bytes = Buffer.byteLength(data);
  if (bytes < LARGE_FRAME_LOG_BYTES) return;
  const frameType = type ?? data.match(/^\{"type":"([^"]+)"/)?.[1] ?? 'other';
  const now = Date.now();
  if (now - (lastLargeFrameLog.get(frameType) ?? -Infinity) < LARGE_FRAME_LOG_INTERVAL_MS) return;
  lastLargeFrameLog.set(frameType, now);
  appLog('core:annex', bytes > MOBILE_WS_FRAME_MAX_BYTES ? 'error' : 'warn', 'Sending a large WebSocket frame', {
    meta: { type: frameType, bytes, mobileLimitBytes: MOBILE_WS_FRAME_MAX_BYTES },
  });
}

/**
 * What a frame of each type becomes when it's over the limit, keeping what it means.
 * Types not here go as they are and are counted: each either has its own bound before this
 * or holds facts that can't be left out. A snapshot isn't here because it has its own
 * limits, in snapshotFrame.
 */
const FRAME_FALLBACKS: Readonly<Record<string, (message: { payload: Record<string, unknown> }) => object>> = {
  // Replay and anything else sending one that didn't start in broadcastAndBuffer.
  'chat:event': (message) => {
    const { event } = message.payload as { event: ChatEvent };
    return { ...message, payload: { ...message.payload, event: boundChatEvent(event, Buffer.byteLength(JSON.stringify(event))) } };
  },
  // A marker naming what changed, with no state. Its reader fetches it through the route a truncated snapshot uses.
  'canvas:state': (message) => {
    const { projectId, scope, state } = message.payload as { projectId?: string | null; scope?: string; state?: unknown };
    return { type: 'canvas:state', payload: { projectId: projectId ?? null, ...(scope && { scope }), stateOmitted: { version: 1, reason: 'frame_limit', bytes: Buffer.byteLength(JSON.stringify(state) ?? '') } } };
  },
  // readBoundedPtyBuffer stops this first. An empty ack would read as a real, blank terminal.
  'pty:attach:ack': (message) => ({ type: 'error', payload: { message: TERMINAL_UNAVAILABLE, op: 'pty:attach', agentId: message.payload.agentId } }),
};

const lastFrameLimitLog = new Map<string, number>();

/**
 * The one check every outgoing frame passes, direct, broadcast or replayed: over
 * ANNEX_FRAME_MAX_BYTES of encoded bytes, it takes its type's fallback. Logs the
 * type and sizes, never the contents.
 */
function enforceFrameLimit(data: string, type?: string): string {
  // A character is at most three UTF-8 bytes, so most frames skip the count.
  if (data.length * 3 < ANNEX_FRAME_MAX_BYTES) return data;
  const bytes = Buffer.byteLength(data);
  if (bytes <= ANNEX_FRAME_MAX_BYTES) return data;
  const frameType = type ?? data.match(/^\{"type":"([^"]+)"/)?.[1] ?? 'other';
  if (frameType === 'snapshot') return data;
  const fallback = FRAME_FALLBACKS[frameType];
  const bounded = fallback ? JSON.stringify(fallback(JSON.parse(data))) : data;
  const boundedBytes = Buffer.byteLength(bounded);
  // A fallback can leave what it can't shorten, and that's still a frame over the limit.
  reportFrameOverLimit(frameType, boundedBytes <= ANNEX_FRAME_MAX_BYTES ? 'fallback' : 'sent_over_limit', bytes, boundedBytes);
  return bounded;
}

function reportFrameOverLimit(type: string, action: 'fallback' | 'sent_over_limit', bytes: number, boundedBytes: number): void {
  recordFrameOverLimit(type, action);
  const now = Date.now();
  if (now - (lastFrameLimitLog.get(type) ?? -Infinity) < LARGE_FRAME_LOG_INTERVAL_MS) return;
  lastFrameLimitLog.set(type, now);
  appLog('core:annex', 'warn', 'A frame was over its limit', {
    meta: { type, action, bytes, boundedBytes, limitBytes: ANNEX_FRAME_MAX_BYTES },
  });
}

const TERMINAL_UNAVAILABLE = 'terminal_unavailable';

/** A terminal's buffer in a frame, leaving room for the rest of it. */
const PTY_BUFFER_MAX_ENCODED_BYTES = ANNEX_FRAME_MAX_BYTES - 1024;

/**
 * A terminal's buffer for a phone, for the attach ack and the buffer route alike. The
 * mirror and raw output both fit themselves by leaving out scrollback, down to the
 * screen alone. This is the final check, for when that's still over. Null means
 * there's no faithful terminal to send, and the caller says so rather than sending an
 * empty one: Clubhouse Go showed 147 draws that as a blank screen with the wrong cursor.
 */
async function readBoundedPtyBuffer(agentId: string, frameType: string) {
  const snapshot = await ptyManager.getSerializedBufferSnapshot(agentId, { maxEncodedBytes: PTY_BUFFER_MAX_ENCODED_BYTES });
  // JSON at most sextuples a character, so most buffers skip the encoding.
  if (snapshot.data.length * 6 + 2 <= PTY_BUFFER_MAX_ENCODED_BYTES) return snapshot;
  const bytes = Buffer.byteLength(JSON.stringify(snapshot.data));
  if (bytes <= PTY_BUFFER_MAX_ENCODED_BYTES) return snapshot;
  reportFrameOverLimit(frameType, 'fallback', bytes, 0);
  return null;
}

/** How a socket gets icons: `refs` if it opted in with `?iconRefs=1` at connect, else inline thumbnails. */
type SnapshotForm = 'inline' | 'refs';
const wsIconRefs = new WeakSet<WebSocket>();
const wsSnapshotVersions = new WeakMap<WebSocket, number>();
const wsApprovalFeatures = new WeakMap<WebSocket, readonly string[]>();
const snapshotFormOf = (ws: WebSocket): SnapshotForm => (wsIconRefs.has(ws) ? 'refs' : 'inline');

const SNAPSHOT_LOG_INTERVAL_MS = 60_000;
let lastSnapshotLog: { result: string; atMs: number } | null = null;

/** Sizes and counts of a snapshot being sent, never its contents. At most once a minute unless the result changes. */
function reportSnapshot(result: SnapshotResult, trigger: SnapshotTrigger, bytes: number, items: number, icons: SnapshotIconStats): void {
  recordSnapshot(result, trigger, { bytes, items, ...icons });
  const now = Date.now();
  if (lastSnapshotLog?.result === result && now - lastSnapshotLog.atMs < SNAPSHOT_LOG_INTERVAL_MS) return;
  lastSnapshotLog = { result, atMs: now };
  appLog('core:annex', result === 'ok' ? 'info' : 'warn', 'Sending a snapshot', {
    meta: { result, trigger, bytes, items, ...icons },
  });
}

/**
 * What a snapshot can do without, in the order it's given up. Canvases go first: they
 * have a route of their own, and phones don't draw them from here. Absent rather than
 * empty, because a client reads an empty field as nothing being there. The icon maps
 * are the exception: a phone keeps old icons only when both are absent, so both are
 * sent empty, and its routes still serve them.
 */
const SNAPSHOT_TRUNCATION_STEPS: ReadonlyArray<{ result: SnapshotResult; omitted: string[]; apply: (payload: Record<string, unknown>) => void }> = [
  {
    result: 'canvas_omitted',
    omitted: ['canvasState', 'appCanvasState'],
    apply: (payload) => { delete payload.canvasState; delete payload.appCanvasState; },
  },
  {
    result: 'icons_dropped',
    omitted: ['agentIcons', 'projectIcons'],
    apply: (payload) => { payload.agentIcons = {}; payload.projectIcons = {}; },
  },
];

/**
 * The same for a socket that fetches its images. Refs go absent, not empty: absent
 * means unknown, so a phone keeps what it has, where `{}` would mean every image was removed.
 */
const SNAPSHOT_REFS_TRUNCATION_STEPS: typeof SNAPSHOT_TRUNCATION_STEPS = [
  SNAPSHOT_TRUNCATION_STEPS[0],
  { result: 'icons_dropped', omitted: ['iconRefs'], apply: (payload) => { delete payload.iconRefs; } },
];

/**
 * A snapshot as one frame, at most SNAPSHOT_FRAME_MAX_BYTES if what can be given up
 * gets it there. `snapshotTruncated` says what was, and that the absence doesn't
 * mean it's gone. The fields left can't be given up, so past that it's reported.
 */
function snapshotFrame({ payload: built, icons, iconRefs, observations }: BuiltSnapshot, trigger: SnapshotTrigger, form: SnapshotForm = 'inline', viewer?: string, version = ANNEX_PROTOCOL_VERSION, features: readonly string[] = [], socket?: WebSocket): string {
  // Identity encoder for the only implemented shape. A future bump needs an explicit
  // down-converter before it can advertise a floor of 2; never just relabel it.
  if (version !== 2 || built.protocolVersion !== 2) throw new Error('Unsupported snapshot encoder');
  const peer = viewer ? findPairedPeer(viewer) : undefined;
  const payload = { ...built, ...grantSnapshotForPeer(snapshotGrantRows(built), {
    fingerprint: viewer ?? '', peer, networkEnabled: annexSettings.networkEnabled(),
    surface: peer ? controllerSurface(peer) : undefined, features,
    sessionOnly: !!viewer && mobileSessionPeers.has(viewer), hostLabel: thisMachine().machine?.name ?? 'Clubhouse',
  }) };
  const items = payload.projects.length + Object.values(payload.agents).reduce((sum, list) => sum + list.length, 0);
  // A phone that fetches images has both legacy maps empty, because it clears its inline icons on seeing either.
  const formPayload: Record<string, unknown> = form === 'refs' ? { ...payload, projectIcons: {}, agentIcons: {}, ...(iconRefs && { iconRefs }) } : { ...payload };
  // Shape 2 is the only implemented encoder. Widen support only with explicit adapters.
  formPayload.protocolVersion = version;
  const observation = socket && observations?.get(socket);
  if (socket && canObserveAgentState(socket) && observation?.current()) formPayload.agentObservation = { version: REMOTE_AGENT_OBSERVATION_VERSION, lastSeq: eventReplay.getLastSeq(), states: observation.states };
  const refCount = iconRefs ? Object.keys(iconRefs.agents).length + Object.keys(iconRefs.projects).length : 0;
  const sentIcons = form === 'refs' ? { iconCount: refCount, iconBytes: 0, iconsLeftOut: 0 } : icons;
  let frame = JSON.stringify({ type: 'snapshot', payload: formPayload });
  let bytes = Buffer.byteLength(frame);
  // Completeness is optional. It must never make a legacy catalog unsendable.
  if (bytes > SNAPSHOT_FRAME_MAX_BYTES && formPayload.agentObservation) {
    delete formPayload.agentObservation;
    frame = JSON.stringify({ type: 'snapshot', payload: formPayload });
    bytes = Buffer.byteLength(frame);
  }
  if (bytes <= SNAPSHOT_FRAME_MAX_BYTES) {
    reportSnapshot(sentIcons.iconsLeftOut > 0 ? 'icons_left_out' : 'ok', trigger, bytes, items, sentIcons);
    return frame;
  }
  const fullBytes = bytes;
  const reduced: Record<string, unknown> = { ...formPayload };
  const omitted: string[] = [];
  let result: SnapshotResult = 'ok';
  for (const step of form === 'refs' ? SNAPSHOT_REFS_TRUNCATION_STEPS : SNAPSHOT_TRUNCATION_STEPS) {
    step.apply(reduced);
    omitted.push(...step.omitted);
    result = step.result;
    frame = JSON.stringify({ type: 'snapshot', payload: { ...reduced, snapshotTruncated: { version: 1, reason: 'frame_limit', omitted, bytes: fullBytes } } });
    bytes = Buffer.byteLength(frame);
    if (bytes <= SNAPSHOT_FRAME_MAX_BYTES) break;
  }
  const iconsGone = omitted.includes('agentIcons') || omitted.includes('iconRefs');
  reportSnapshot(bytes > MOBILE_WS_FRAME_MAX_BYTES ? 'over_mobile_limit' : result, trigger, bytes, items, iconsGone
    ? { iconCount: 0, iconBytes: 0, iconsLeftOut: sentIcons.iconCount + sentIcons.iconsLeftOut }
    : sentIcons);
  return frame;
}

function snapshotGrantRows(payload: BuiltSnapshot['payload']): MobileGrantRequest[] {
  return (payload.grantRequests as MobileGrantRequest[] | undefined) ?? [];
}

/** Every authenticated paired socket gets its own approval projection, including phone relays. */
function grantViewerOf(_built: BuiltSnapshot, ws: WebSocket): string | undefined {
  return wsPeerFingerprints.get(ws)?.toLowerCase();
}

/** Most frames held for one socket: as many as the replay buffer keeps. */
const HELD_FRAMES_MAX = 10_000;
const HELD_BYTES_MAX = 32 * 1024 * 1024;

type LiveAudience = ReadonlyMap<WebSocket, () => boolean>;

interface HeldFrames {
  frames: (string | { data: string; current: () => boolean })[];
  bytes: number;
  /** A try at the snapshot failed and another is due: replies go out so commands work, events stay back. */
  retrying: boolean;
  /** The snapshot's `lastSeq`: every event after it is held. */
  cursor: number;
}

/**
 * Frames for a socket still waiting on its first snapshot. It's in `wss.clients`
 * from the start and the build awaits disk, so without this it gets live events
 * before it has a cursor to read them against. The strings are shared with every
 * other socket, so holding them costs little.
 */
const heldFrames = new WeakMap<WebSocket, HeldFrames>();
/** Every socket with frames held: what the next build serves. */
const firstSnapshotWaiters = new Set<WebSocket>();

/**
 * Hold a frame for later. Past the limits, what's held is dropped, and the cursor
 * stays where it was. The phone then sees a jump in seq after its snapshot, and
 * replay fills that in, or says it can't. Moving the cursor would lose those events
 * for good: a phone doesn't replay what's behind its cursor. Closing would not help
 * either. iOS can't see a close code, and a phone reconnects within a second into
 * another build.
 */
function holdFrame(held: HeldFrames, data: string, current?: () => boolean): void {
  held.frames.push(current ? { data, current } : data);
  held.bytes += Buffer.byteLength(data);
  if (held.frames.length <= HELD_FRAMES_MAX && held.bytes <= HELD_BYTES_MAX) return;
  appLog('core:annex', 'warn', 'Dropping held frames for a socket with no snapshot yet', {
    meta: { frames: held.frames.length, bytes: held.bytes },
  });
  held.frames = [];
  held.bytes = 0;
}

/** Send what was held, in order and in one tick, so nothing live can land between them. */
function releaseFrames(ws: WebSocket): void {
  const held = heldFrames.get(ws);
  heldFrames.delete(ws);
  firstSnapshotWaiters.delete(ws);
  if (!held || ws.readyState !== WebSocket.OPEN) return;
  for (const frame of held.frames) {
    if (typeof frame === 'string') ws.send(frame);
    else {
      // Check and hand off in one main-loop turn. Bytes handed to the network cannot be recalled.
      try { if (frame.current()) ws.send(frame.data); } catch { /* telemetry-exempt: a transport error may include the private frame. */ }
    }
  }
}

/** After a failed build, how long until the next. Past the end, the last one repeats. */
const SNAPSHOT_RETRY_DELAYS_MS = [2000, 8000, 30_000, 60_000];
/**
 * How long a snapshot too large to send is taken at its word. It stays too large
 * until something changes, so this is only a backstop.
 */
const SNAPSHOT_OVERSIZE_RETRY_MS = 5 * 60_000;
/** A change is worth a look, but only this often: a busy host could otherwise rebuild a huge snapshot nonstop. */
const SNAPSHOT_OVERSIZE_RECHECK_MS = 30_000;

/**
 * Snapshots can't be sent right now, and when to try again. This covers the whole
 * host rather than each socket: phones reconnect every few seconds, and each new
 * socket wanting its own build is how a failure turns into constant work. Inside the
 * window nothing builds, and a phone hears `snapshot_failed` at once. When it ends,
 * one refresh runs and serves everyone waiting.
 */
let snapshotBlock: { kind: 'failed' | 'oversize'; until: number; startedAt: number } | null = null;
let snapshotFailures = 0;
let snapshotOversizeRecheck: ReturnType<typeof setTimeout> | null = null;
let snapshotBlockTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * A snapshot built while an icon couldn't be read for a reason that can pass has no
 * `iconRefs`, and nothing else may change for a long time. So once the icon's retry is
 * due, one refresh tries again. Bounded: an icon that keeps failing counts as no image
 * after a few tries (icon-images.ts), and these refreshes stop after a few in a row.
 */
const ICON_RETRY_REFRESH_MAX = 3;
/** Past the icon's retry time, so the refresh reads the file again rather than its cached failure. */
const ICON_RETRY_REFRESH_DELAY_MS = ICON_RETRY_MS + 1_000;
let iconRetryRefresh: ReturnType<typeof setTimeout> | null = null;
let iconRetryRefreshes = 0;

function noteSnapshotIconsUnknown(unknown: boolean): void {
  if (!unknown) { iconRetryRefreshes = 0; return; }
  if (iconRetryRefresh || iconRetryRefreshes >= ICON_RETRY_REFRESH_MAX) return;
  iconRetryRefreshes++;
  iconRetryRefresh = setTimeout(() => {
    iconRetryRefresh = null;
    // No one to tell: the next socket's own build reads the icons again.
    if (!wss || wss.clients.size === 0) { iconRetryRefreshes = 0; return; }
    broadcastSnapshotRefresh();
  }, ICON_RETRY_REFRESH_DELAY_MS);
  iconRetryRefresh.unref?.();
}

function setSnapshotBlock(kind: 'failed' | 'oversize'): void {
  // Several builds can fail together: that's one failure, not several steps of backoff.
  if (kind === 'failed' && snapshotBlock && Date.now() < snapshotBlock.until) return;
  const delay = kind === 'oversize'
    ? SNAPSHOT_OVERSIZE_RETRY_MS
    : SNAPSHOT_RETRY_DELAYS_MS[Math.min(snapshotFailures++, SNAPSHOT_RETRY_DELAYS_MS.length - 1)];
  snapshotBlock = { kind, until: Date.now() + delay, startedAt: Date.now() };
  if (snapshotBlockTimer) clearTimeout(snapshotBlockTimer);
  snapshotBlockTimer = setTimeout(() => {
    snapshotBlockTimer = null;
    // A timer can fire just before the clock reaches `until`, and this retry must not hit its own gate.
    if (snapshotBlock) snapshotBlock.until = 0;
    // With no one connected there's no one to build for. The next to connect tries.
    if (firstSnapshotWaiters.size > 0 || (wss && wss.clients.size > 0)) broadcastSnapshotRefresh();
  }, delay);
  snapshotBlockTimer.unref?.();
}

function clearSnapshotBlock(): void {
  snapshotBlock = null;
  snapshotFailures = 0;
  if (snapshotBlockTimer) clearTimeout(snapshotBlockTimer);
  snapshotBlockTimer = null;
}

/** Tell the phone once, and keep the socket and its commands. Events stay back until a snapshot goes out. */
function firstSnapshotFailed(ws: WebSocket): void {
  const held = heldFrames.get(ws);
  if (!held || ws.readyState !== WebSocket.OPEN) return;
  try {
    if (!held.retrying) ws.send(JSON.stringify({ type: 'error', payload: { message: 'snapshot_failed' } }));
  } catch (sendErr) {
    appLog('core:annex', 'debug', 'Failed to send error to client (client likely disconnected)', {
      meta: { error: sendErr instanceof Error ? sendErr.message : String(sendErr) },
    });
  }
  held.retrying = true;
}

/** Send a built snapshot as this socket's first, and what was held after it. False if it's too large to send. */
function deliverFirstSnapshot(ws: WebSocket, held: HeldFrames, built: BuiltSnapshot, trigger: SnapshotTrigger): boolean {
  const frame = snapshotFrame({ ...built, payload: { ...built.payload, lastSeq: held.cursor } }, trigger, snapshotFormOf(ws), grantViewerOf(built, ws), wsSnapshotVersions.get(ws), wsApprovalFeatures.get(ws), ws);
  if (Buffer.byteLength(frame) > MOBILE_WS_FRAME_MAX_BYTES) return false;
  noteFrameSize(frame, 'snapshot');
  ws.send(frame);
  releaseFrames(ws);
  issuePrivateStreamScope(ws);
  return true;
}

/**
 * A socket's first snapshot, then what was held for it. Until one is sent the
 * phone has no baseline for events, so they stay back, within the limits in
 * holdFrame, while WebSocket replies still go out. HTTP isn't involved at all.
 * The socket waits on the host's one build, joining it if one is running.
 * If none can be sent it hears `snapshot_failed` once, and the socket stays open: a
 * phone has its own grace period, and closing would only bring it back sooner.
 */
function sendFirstSnapshot(ws: WebSocket): void {
  if (snapshotBlock && Date.now() < snapshotBlock.until) firstSnapshotFailed(ws);
  // The window is over but nothing has worked since, so connected phones are owed one too.
  else if (snapshotBlock && !refreshInFlight) broadcastSnapshotRefresh();
  else startSnapshotBuild();
}

function broadcastWs(message: object): void {
  broadcastFrame((message as { type?: string }).type ?? 'other', JSON.stringify(message));
}

/** A desktop whose control connection agreed to these change events (#5470). Never a phone or an older desktop: they'd get a frame they don't know. */
function follows(client: WebSocket, feature: typeof GROUP_CHANGE_EVENTS_FEATURE | typeof IMPORT_CHANGE_EVENTS_FEATURE): boolean {
  const fingerprint = wsPeerFingerprints.get(client);
  return !!fingerprint && annexControl.peerAgreedFeature(fingerprint, feature);
}
const followsGroupChanges = (client: WebSocket): boolean => follows(client, GROUP_CHANGE_EVENTS_FEATURE);
const followsImportChanges = (client: WebSocket): boolean => follows(client, IMPORT_CHANGE_EVENTS_FEATURE);

function sendImportsChanged(): void {
  if (![...(wss?.clients ?? [])].some(followsImportChanges)) return;
  broadcastFrame(PROJECT_IMPORTS_CHANGED_EVENT, JSON.stringify({ type: PROJECT_IMPORTS_CHANGED_EVENT, payload: {} }), undefined, followsImportChanges);
}

function sendGroupChange(type: string, projectIds: ChangedGroupIds): void {
  if (![...(wss?.clients ?? [])].some(followsGroupChanges)) return;
  broadcastFrame(type, JSON.stringify({ type, payload: { projectIds } }), undefined, followsGroupChanges);
}

/** Rosters are compared with what was last sent, so other computers fetch pages only when one shows something new. */
async function sendRosterChange(ids: ChangedGroupIds): Promise<void> {
  if (![...(wss?.clients ?? [])].some(followsGroupChanges)) return;
  try {
    const { groupProjectRoster } = await import('./group-project-roster');
    const changed = await groupProjectRoster.changedForReaders(ids);
    if (changed.length > 0) sendGroupChange(ROSTER_CHANGED_EVENT, changed);
  } catch (err) {
    // telemetry-exempt: readers are told to look rather than left with an old roster; logged
    appLog('core:annex', 'warn', 'Could not compare group project rosters', { meta: { error: err instanceof Error ? err.message : String(err) } });
    sendGroupChange(ROSTER_CHANGED_EVENT, ids);
  }
}

function broadcastFrame(type: string, frame: string, form?: SnapshotForm, only?: (client: WebSocket) => boolean, audience?: LiveAudience): number {
  if (!wss) return 0;
  const data = enforceFrameLimit(frame, type);
  noteFrameSize(data, type);
  let sendFailures = 0;
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && (!form || snapshotFormOf(client) === form) && (!only || only(client))) {
      try {
        const held = heldFrames.get(client);
        // A socket waiting on its first snapshot gets it from the same build, with its own cursor.
        if (held && type === 'snapshot') continue;
        const current = audience?.get(client);
        // Synchronous with revocation and retirement, including when a previous send retired another viewer.
        if (audience && !current?.()) continue;
        if (held) holdFrame(held, data, current);
        else client.send(data);
      } catch (err) {
        sendFailures++;
        if (audience) continue;
        appLog('core:annex', 'warn', 'broadcastWs: failed to send to client', {
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    }
  }
  recordBroadcast(type, Buffer.byteLength(data), sendFailures);
  return sendFailures;
}


/** Observation summaries never enter the shared replay or another socket's snapshot. */
const observationProjectPaths = new Map<string, string>();
const observationRevisions = new Map<string, number>();
let observationEpoch = 0;
const ptyObservationListeners = new Map<string, () => void>();
let offObservationSources: (() => void) | undefined;

// One outstanding transcript read per runtime, including a timed-out disk read.
// A stuck summary cannot block snapshots or accumulate additional reads.
interface ObservationRead { read: Promise<PendingFold | null> }
const observationReads = new WeakMap<AgentRuntime, ObservationRead>();
function readObservationRequests(runtime: AgentRuntime, current: () => boolean): Promise<PendingFold | null> {
  const previous = observationReads.get(runtime);
  if (previous) {
    // Never reuse a read captured for another audience or pending-card revision.
    // A new capture reads afresh after the earlier disk operation completes.
    return previous.read.then((): Promise<PendingFold | null> | null => !current() || observationReads.get(runtime) === previous
      ? null : readObservationRequests(runtime, current));
  }
  const source = readRuntimeSessionFold(runtime).then((fold): PendingFold => fold.pending, (): null => {
    appLog('core:annex', 'warn', 'Remote observation transcript unavailable');
    return null;
  });
  const read = new Promise<PendingFold | null>(resolve => {
    const timer = setTimeout(() => { resolve(null); }, 5000);
    timer.unref?.();
    void source.then((requests): void => { clearTimeout(timer); observationReads.delete(runtime); resolve(requests); });
  });
  observationReads.set(runtime, { read });
  return read;
}

/** Observation is a desktop read surface. Client query/telemetry hints are never authority. */
function canObserveAgentState(ws: WebSocket): boolean {
  const fingerprint = wsPeerFingerprints.get(ws);
  const peer = fingerprint ? findPairedPeer(fingerprint) : undefined;
  return ws.readyState === WebSocket.OPEN && wsAuthTypes.get(ws) === 'mtls' && !!fingerprint
    && !!peer && peer.kind === 'desktop' && !peer.networkPending && !mobileSessionPeers.has(fingerprint)
    && annexPeers.controlsThisMachine(peer) && controlStillAllowed(ws);
}

function hasObservationAudience(supplied?: LiveAudience): boolean {
  for (const ws of wss?.clients ?? []) {
    if (canObserveAgentState(ws) && (!supplied || supplied.get(ws)?.() === true)) return true;
  }
  return false;
}

function observationDurablePath(agentId: string): string | undefined {
  if (trackedQuickAgents.has(agentId)) return undefined;
  const path = agentRegistry.get(agentId)?.projectPath ?? observationProjectPaths.get(agentId);
  const durable = path && agentConfig.peekCachedDurableConfig(path, agentId);
  return durable && !isDisposedAgent(durable) && !durable.controllerHelper ? path : undefined;
}

type CapturedObservation = { audience: LiveAudience; state: RemoteAgentState; current: () => boolean };
async function captureAgentObservation(agentId: string, supplied?: LiveAudience, turn?: ChatSessionState): Promise<CapturedObservation | null> {
  const server = wss, generation = serverGeneration, epoch = mobileCommands.epoch;
  if (!server || !tlsServer || !hasObservationAudience(supplied) || trackedQuickAgents.has(agentId)) return null;
  const registration = agentRegistry.get(agentId), runtime = getAgentRuntime(agentId);
  const projectPath = registration?.projectPath ?? observationProjectPaths.get(agentId);
  if (!projectPath) return null;
  const durable = agentConfig.peekCachedDurableConfig(projectPath, agentId);
  const projects = projectStore.projectRegistryMutationState();
  if (projects.pending || !durable || isDisposedAgent(durable) || durable.controllerHelper) return null;
  const identity = heldAgentIdentityKey(durable), nonce = registration?.nonce, kind = registration?.runtime;
  const session = runtime?.getSessionId?.(), native = runtime?.getNativeSessionId?.(), display = runtime?.getDisplayRunId?.();
  const terminalProcess = runtime?.kind === 'pty' ? ptyManager.processIdentity(agentId) : undefined;
  const running = !!registration;
  const runtimeCurrent = running && kind === 'chat' ? runtime?.captureObservationWitness?.() : undefined;
  if (running && kind === 'chat' && !runtimeCurrent?.()) return null;
  if (running && (!nonce || runtime?.kind === 'chat' && !runtime.isRunning())) return null;
  const revision = observationRevisions.get(agentId);
  const current = (): boolean => {
    const now = projectStore.projectRegistryMutationState();
    const config = agentConfig.peekCachedDurableConfig(projectPath, agentId);
    return wss === server && !!tlsServer && serverGeneration === generation && mobileCommands.epoch === epoch
      && !now.pending && now.generation === projects.generation && !!config && !isDisposedAgent(config)
      && !config.controllerHelper && heldAgentIdentityKey(config) === identity
      && agentRegistry.get(agentId) === registration && registration?.nonce === nonce && registration?.runtime === kind
      && (!registration || registration.projectPath === projectPath)
      && observationRevisions.get(agentId) === revision && (!running || kind !== 'chat' || runtimeCurrent?.() === true)
      && (runtime?.kind !== 'pty' || ptyManager.processIdentity(agentId) === terminalProcess)
      && (runtime?.kind !== 'chat' || getAgentRuntime(agentId) === runtime && runtime.getSessionId?.() === session
        && runtime.getNativeSessionId?.() === native && runtime.getDisplayRunId?.() === display && (!running || runtime.isRunning() && !['sleeping', 'error'].includes(runtime.getState())));
  };
  const audience = new Map<WebSocket, () => boolean>();
  for (const ws of server.clients) {
    const fingerprint = wsPeerFingerprints.get(ws), incarnation = wsPeerIncarnations.get(ws), connection = statusConnections.get(ws);
    if (!fingerprint || !incarnation || !canObserveAgentState(ws) || supplied && !supplied.has(ws)) continue;
    const pairing = humanPairings.capture(fingerprint);
    const allowed = (): boolean => current() && server.clients.has(ws) && ws.readyState === WebSocket.OPEN
      && wsPeerFingerprints.get(ws) === fingerprint && wsPeerIncarnations.get(ws) === incarnation
      && statusConnections.get(ws) === connection && pairing.current() && canObserveAgentState(ws) && (!supplied || supplied.get(ws)?.() === true);
    if (allowed()) audience.set(ws, allowed);
  }
  if (!audience.size) return null;
  const state = turn ?? runtime?.getTurnState?.() ?? runtime?.getState() ?? 'unknown';
  let pendingQuestions: RemoteAgentState['pendingQuestions'] = [], pendingPermissions: RemoteAgentState['pendingPermissions'] = [];
  if (running && runtime?.kind === 'chat' && (state === 'waiting_input' || state === 'waiting_permission')) {
    try {
      const requests = await readObservationRequests(runtime, current);
      if (!requests) return null;
      if (!current() || ![...audience.values()].some(allowed => allowed())) return null;
      const own = (event: ChatEvent) => event.agentId === agentId && event.sessionId === session;
      const pending = pendingOf(requests);
      pendingQuestions = summarizePendingQuestions(pending.pendingQuestions.filter(own));
      pendingPermissions = summarizePendingPermissions(pending.pendingPermissions.filter(own));
    } catch {
      // telemetry-exempt: no transcript/error content is exported; missing completeness retains polling.
      appLog('core:annex', 'warn', 'Remote observation summary unavailable');
      return null;
    }
  }
  const summary = parseRemoteAgentState({ running, runtime: registration?.runtime ?? null,
    turnState: !running ? 'idle' : state === 'sleeping' ? 'unknown' : state, pendingQuestions, pendingPermissions,
    ...(!running ? { sleepReason: durable.lastSleep?.reason ?? null, exitCode: durable.lastSleep?.exitCode ?? null } : {}) });
  return summary && current() ? { audience, state: summary, current } : null;
}

function pushAgentObservation(agentId: string, audience?: LiveAudience, turn?: ChatSessionState): void {
  if (!hasObservationAudience(audience) || !observationDurablePath(agentId)) return;
  observationEpoch++;
  observationRevisions.set(agentId, (observationRevisions.get(agentId) ?? 0) + 1);
  void captureAgentObservation(agentId, audience, turn).then((captured): void => {
    if (captured?.current() && hasObservationAudience(captured.audience)) broadcastAndBuffer('agent:observation', { agentId, state: captured.state }, undefined, captured.audience);
    else if (hasObservationAudience()) broadcastSnapshotRefresh(); // Failed completeness must restore the receiver's poll fallback.
  }).catch((): void => { appLog('core:annex', 'warn', 'Remote observation publication failed'); if (hasObservationAudience()) broadcastSnapshotRefresh(); });
}

async function prepareSnapshotObservations(built: BuiltSnapshot): Promise<void> {
  if (!hasObservationAudience()) return; // Phones/bearer sockets do not read observation-only runtime stores.
  const captures = await Promise.all(Object.values(built.payload.agents).flat().map(async (value): Promise<readonly [string, CapturedObservation | null] | null> => {
    const agentId = (value as { id?: string }).id;
    if (agentId) observePtyAgent(agentId);
    return agentId ? [agentId, await captureAgentObservation(agentId)] as const : null;
  }));
  built.observations = new Map();
  for (const ws of wss?.clients ?? []) {
    const states: Record<string, RemoteAgentState> = {}, checks: Array<() => boolean> = [];
    const server = wss, generation = serverGeneration, epoch = mobileCommands.epoch;
    const fingerprint = wsPeerFingerprints.get(ws), incarnation = wsPeerIncarnations.get(ws), connection = statusConnections.get(ws);
    if (!fingerprint || !incarnation || !canObserveAgentState(ws)) continue;
    const pairing = humanPairings.capture(fingerprint);
    checks.push(() => wss === server && serverGeneration === generation && mobileCommands.epoch === epoch
      && !!tlsServer && !!server?.clients.has(ws) && ws.readyState === WebSocket.OPEN && pairing.current()
      && wsPeerFingerprints.get(ws) === fingerprint && wsPeerIncarnations.get(ws) === incarnation
      && statusConnections.get(ws) === connection && canObserveAgentState(ws));
    let complete = true;
    for (const entry of captures) {
      if (!entry || !entry[1]?.audience.has(ws)) { complete = false; break; }
      states[entry[0]] = entry[1].state;
      checks.push(entry[1].audience.get(ws)!);
    }
    if (complete) built.observations.set(ws, { states, current: () => checks.every(check => check()) });
  }
}

function observePtyAgent(agentId: string): void {
  if (!hasObservationAudience() || ptyObservationListeners.has(agentId) || !observationDurablePath(agentId)) return;
  const runtime = getAgentRuntime(agentId);
  if (runtime?.kind !== 'pty') return;
  ptyObservationListeners.set(agentId, runtime.onStateChange(() => pushAgentObservation(agentId)));
}

// Chat read authority = current pairing + controller auth + exact agent/session.
// Bind the registered durable by id and project, never a name or event-provided recipient.
function captureInstallationChat(origin: InstallationOutput): ChatEventListener | undefined {
  const { agentId, sessionId } = origin;
  const server = wss, generation = serverGeneration, epoch = mobileCommands.epoch;
  if (!server) return;
  // Account for missed live output at publication even if every socket was
  // excluded at capture. Never carry an old cursor into a restarted server.
  const gap = () => {
    if (wss === server && generation === serverGeneration) eventReplay.pushEvent('chat:event', null);
  };
  if (!server.clients.size) return gap;
  const runtime = getAgentRuntime(agentId), registration = agentRegistry.get(agentId);
  if (!tlsServer || runtime?.kind !== 'chat' || !origin.isRuntime(runtime)
    || registration?.runtime !== 'chat' || !registration.nonce) return gap;
  const { nonce, projectPath } = registration;
  const projects = projectStore.projectRegistryMutationState();
  const native = runtime.getNativeSessionId?.(), display = runtime.getDisplayRunId?.();
  const durable = agentConfig.peekCachedDurableConfig(projectPath, agentId);
  if (projects.pending || !durable || durable.id !== agentId || isDisposedAgent(durable) || durable.controllerHelper) return gap;
  const identity = heldAgentIdentityKey(durable);
  const readable = () => {
    const now = projectStore.projectRegistryMutationState();
    const agent = agentConfig.peekCachedDurableConfig(projectPath, agentId);
    return !!tlsServer && wss === server && generation === serverGeneration && epoch === mobileCommands.epoch
      && !now.pending && now.generation === projects.generation && agent?.id === agentId && !isDisposedAgent(agent)
      && !agent.controllerHelper && heldAgentIdentityKey(agent) === identity && agentRegistry.get(agentId) === registration
      && registration.nonce === nonce && registration.projectPath === projectPath && registration.runtime === 'chat'
      && getAgentRuntime(agentId) === runtime && runtime.agentId === agentId && runtime.isRunning()
      && !['sleeping', 'error'].includes(runtime.getState()) && runtime.getSessionId?.() === sessionId
      && runtime.getNativeSessionId?.() === native && runtime.getDisplayRunId?.() === display && !origin.stale();
  };
  const audience = new Map<WebSocket, () => boolean>();
  for (const ws of server.clients) {
    const fingerprint = wsPeerFingerprints.get(ws), incarnation = wsPeerIncarnations.get(ws);
    if (!fingerprint || !incarnation) continue;
    const pairing = humanPairings.capture(fingerprint), connection = statusConnections.get(ws);
    // Each reverse subscription owns a distinct virtual socket, just like a direct connection.
    const current = () => server.clients.has(ws) && ws.readyState === WebSocket.OPEN && statusConnections.get(ws) === connection
      && wsPeerFingerprints.get(ws) === fingerprint && wsPeerIncarnations.get(ws) === incarnation
      && pairing.current() && controlStillAllowed(ws) && readable();
    if (current()) audience.set(ws, current);
  }
  if (!audience.size) return gap;
  return event => {
    if (event.agentId === agentId && event.sessionId === sessionId && [...audience.values()].some(current => current())) {
      publishAnnexChat(event, audience);
    } else gap();
  };
}

function publishAnnexChat(event: ChatEvent, audience?: LiveAudience): void {
  noteAgentActivity(event.agentId, event.ts);
  if (event.type === 'session_ended') forgetAppendedNotes(event.agentId, event.sessionId);
  // The Dispatcher's chat goes as its group chat shows it (#3043): fewer events, the same shape.
  const shown = phoneChatEvent(event);
  // Remote clients never get desktop paths or inline image bytes (#2453).
  if (shown) broadcastAndBuffer('chat:event', { agentId: event.agentId, event: remoteChatEvent(shown) }, chatEventTraceparent(event), audience);
  pushChatStatus(event, audience);
}

/** Broadcast a message and push it to the replay buffer. */
function broadcastAndBuffer(type: string, payload: unknown, context?: string, audience?: LiveAudience): void {
  if (type === 'agent:observation' && (!audience || !hasObservationAudience(audience))) return;
  if (audience && ![...audience.values()].some(current => current())) {
    if (wss) eventReplay.pushEvent('chat:event', null);
    return;
  }
  const tc = validatedTraceparent(type === 'chat:event' ? context : context ?? currentRequestTraceparent());
  // Serialized once, here, because a frame's size decides what's kept for replay as well as what's sent.
  const { payload: bounded, json: boundedJson } = boundEventPayload(type, payload);
  const omitted = omittedFrame(type, bounded, boundedJson);
  const frameType = omitted ? 'frame:omitted' : type;
  const kept = omitted ?? bounded;
  const json = omitted ? JSON.stringify(omitted) : boundedJson;
  // Shared replay carries only a gap. Catch-up reads the transcript under current read authority.
  const seq = audience ? eventReplay.pushEvent('chat:event', null) : eventReplay.pushEvent(frameType, kept, tc, Buffer.byteLength(json));
  broadcastFrame(frameType, `{"type":${JSON.stringify(frameType)},"payload":${json},"seq":${seq}${tc ? `,"tc":${JSON.stringify(tc)}` : ''}}`, undefined, undefined, audience);
}

/**
 * What can be left out of the stream as the last resort: an event carrying no state.
 * An allowlist, so a new type isn't one until someone decides that. Anything with an
 * approval, a question, a queue or a status has its own path, or goes as it is and
 * is reported. A phone advances its cursor past this and doesn't fetch, so the text
 * shows on the next read of `/chat`, and stays on the desktop.
 */
const OMITTABLE_CHAT_EVENT_TYPES: ReadonlySet<string> = new Set(['agent_message', 'agent_message_chunk', 'agent_thought', 'agent_thought_chunk']);

/** Room in a frame for its type, seq and trace context around the payload. */
const FRAME_ENVELOPE_BYTES = 1024;

/**
 * An event no phone can receive: the transport closes the socket on it. Sent once live,
 * that costs a reconnect, and the new connection's first snapshot is past it. Sent on replay
 * it would be every time, for as long as the buffer keeps it, so replay across it answers
 * `replay:gap`. Clubhouse Go measured that phones ignore that frame's `lastSeq`, so what ends
 * this is the fresh cursor each connection takes below, not the gap's.
 */
function cannotBeReplayed(event: { type: string; payload: unknown }): boolean {
  if (event.payload === null && event.type === 'chat:event') return true;
  const json = JSON.stringify(event.payload) ?? '';
  return json.length * 3 + FRAME_ENVELOPE_BYTES > MOBILE_WS_FRAME_MAX_BYTES && Buffer.byteLength(json) + FRAME_ENVELOPE_BYTES > MOBILE_WS_FRAME_MAX_BYTES;
}

/** The frame:omitted payload for an event over the limit, in place of it, or null if it stays as it is. */
function omittedFrame(type: string, payload: unknown, json: string): Record<string, unknown> | null {
  if (type !== 'chat:event' || (json.length * 3 + FRAME_ENVELOPE_BYTES) < ANNEX_FRAME_MAX_BYTES) return null;
  const bytes = Buffer.byteLength(json);
  if (bytes + FRAME_ENVELOPE_BYTES <= ANNEX_FRAME_MAX_BYTES) return null;
  const { agentId, event } = payload as { agentId: string; event: ChatEvent };
  if (!OMITTABLE_CHAT_EVENT_TYPES.has(event.type)) return null;
  const omitted = { version: 1, originalType: type, eventType: event.type, agentId, sessionId: event.sessionId, eventSeq: event.seq, bytes };
  reportFrameOverLimit(type, 'fallback', bytes, Buffer.byteLength(JSON.stringify(omitted)));
  return omitted;
}

/** An event's payload as Annex keeps and sends it, and that as JSON. Most pass through unchanged. */
function boundEventPayload(type: string, payload: unknown): { payload: unknown; json: string } {
  const json = JSON.stringify(payload) ?? 'null';
  if (type === 'chat:event' && (payload as { event?: ChatEvent }).event?.type === 'permission_request') {
    recordToolInputSize(toolInputSizeBucket(Buffer.byteLength(json)));
  }
  // A character is at most three UTF-8 bytes, so most events skip the count.
  if (json.length * 3 <= OUTER_TOOL_INPUT_MAX_BYTES) return { payload, json };
  if (type === 'hook:event') {
    const hook = payload as { event: AgentHookEvent };
    const input = boundToolInput(hook.event.toolInput);
    if (!input.toolInputTruncated) return { payload, json };
    recordFrameOverLimit(type, 'fallback');
    const next = { ...hook, event: { ...hook.event, ...input } };
    return { payload: next, json: JSON.stringify(next) };
  }
  if (type === 'permission:request') {
    const request = payload as { toolInput?: Record<string, unknown> };
    const input = boundToolInput(request.toolInput);
    if (!input.toolInputTruncated) return { payload, json };
    recordFrameOverLimit(type, 'fallback');
    const next = { ...request, ...input };
    return { payload: next, json: JSON.stringify(next) };
  }
  if (type !== 'chat:event' || json.length * 3 <= PERMISSION_INPUT_MAX_BYTES) return { payload, json };
  const bytes = Buffer.byteLength(json);
  const { agentId, event } = payload as { agentId: string; event: ChatEvent };
  const bounded = boundChatEvent(event, bytes);
  if (bounded === event) return { payload, json };
  recordFrameOverLimit(type, 'fallback');
  const next = { agentId, event: bounded };
  return { payload: next, json: JSON.stringify(next) };
}

// ---------------------------------------------------------------------------
// Icon endpoints (Issue 2)
// ---------------------------------------------------------------------------

/**
 * An icon's bounded image, the same one a snapshot describes: a phone decodes all
 * of it. No such image is a 404, and the phone draws initials. One that can't be read
 * right now is a 503, and the phone keeps what it has. The ETag is the
 * current version, whichever was asked for: `?v=` only decides how long it can be
 * kept, so a stale request gets the new image and a short answer on caching.
 */
async function sendIconImage(req: http.IncomingMessage, res: http.ServerResponse, filePath: string | null | undefined, requested: string | null): Promise<void> {
  const image = filePath ? await readIconImage(filePath) : null;
  if (image === ICON_TEMPORARILY_UNAVAILABLE) {
    res.setHeader('Retry-After', '30');
    sendJson(res, 503, { error: 'icon_unavailable' });
    return;
  }
  if (!image) {
    sendJson(res, 404, { error: 'icon_not_found' });
    return;
  }
  const etag = `"${image.version}"`;
  const cacheControl = requested === null ? 'private, max-age=3600'
    : requested === image.version ? 'private, max-age=31536000, immutable' : 'private, no-cache';
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl });
    res.end();
    return;
  }
  const buf = Buffer.from(image.dataUrl.slice(image.dataUrl.indexOf(',') + 1), 'base64');
  res.writeHead(200, { 'Content-Type': image.type, 'Content-Length': buf.length, ETag: etag, 'Cache-Control': cacheControl });
  res.end(buf);
}

async function handleIconRequest(req: http.IncomingMessage, res: http.ServerResponse, url: string): Promise<boolean> {
  const { pathname, searchParams } = new URL(url, 'http://icons');
  const requested = searchParams.get('v');

  // GET /api/v1/icons/agent/:agentId
  const agentIconMatch = pathname.match(/^\/api\/v1\/icons\/agent\/([^/]+)$/);
  if (agentIconMatch) {
    const agentId = decodeURIComponent(agentIconMatch[1]);
    // The Dispatcher is in no project (#2533); anyone else, find across all projects
    let iconFilename = activeDispatcher(agentId)?.config.icon;
    const projects = iconFilename ? [] : await projectStore.list();
    for (const proj of projects) {
      const durables = await agentConfig.listDurable(proj.path);
      const agent = durables.find((d) => d.id === agentId);
      if (agent?.icon) {
        iconFilename = agent.icon;
        break;
      }
    }
    await sendIconImage(req, res, iconFilename ? await agentConfig.agentIconFilePath(iconFilename) : null, requested);
    return true;
  }

  // GET /api/v1/icons/project/:projectId
  const projectIconMatch = pathname.match(/^\/api\/v1\/icons\/project\/([^/]+)$/);
  if (projectIconMatch) {
    const projectId = decodeURIComponent(projectIconMatch[1]);
    const projects = await projectStore.list();
    const project = projects.find((p) => p.id === projectId);
    await sendIconImage(req, res, project?.icon ? await projectStore.iconFilePath(project.icon) : null, requested);
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Agent readiness helper
// ---------------------------------------------------------------------------

/**
 * Poll until the agent is registered as running (PTY or headless).
 * spawnAgent() resolves after the process is launched but before runtime
 * registration completes, so a brief poll avoids the race where
 * broadcastSnapshotRefresh() builds a snapshot showing 'sleeping'.
 */
async function waitForAgentRunning(agentId: string, maxAttempts = 10, intervalMs = 100): Promise<void> {
  for (let i = 0; i < maxAttempts; i++) {
    if (isAgentRunning(agentId)) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  // If the agent never registered, continue anyway — the snapshot will show
  // 'sleeping' which is better than blocking indefinitely.
  appLog('core:annex', 'warn', 'Agent did not register as running within timeout', {
    meta: { agentId, maxAttempts, intervalMs },
  });
}

// ---------------------------------------------------------------------------
// Quick agent helpers (Issue 6)
// ---------------------------------------------------------------------------

async function findProjectById(projectId: string) {
  const projects = await projectStore.list();
  return projects.find((p) => p.id === projectId);
}

const SAFE_ERROR_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/;

/** Bounded error metadata for telemetry-exempt catch logs: never message, stack, paths or content. */
function boundedErrorMeta(err: unknown): { errorName: string; errorCode?: string } {
  const rawName = err instanceof Error ? err.name : typeof err;
  const errorName = typeof rawName === 'string' && SAFE_ERROR_TOKEN.test(rawName) ? rawName : 'Error';
  const rawCode = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
  const errorCode = typeof rawCode === 'string' && SAFE_ERROR_TOKEN.test(rawCode) ? rawCode : undefined;
  return errorCode ? { errorName, errorCode } : { errorName };
}

type AgentLookupEntry = {
  config: Awaited<ReturnType<typeof agentConfig.listDurable>>[number];
  project: Awaited<ReturnType<typeof projectStore.list>>[number];
};

interface AgentLookupCache {
  generation: number;
  projectsSignature: string;
  builtAt: number;
  byId: Map<string, AgentLookupEntry>;
}

const AGENT_LOOKUP_CACHE_TTL_MS = 30_000;
let agentLookupCache: AgentLookupCache | null = null;
let agentLookupBuild: {
  generation: number;
  projectsSignature: string;
  promise: Promise<Map<string, AgentLookupEntry>>;
} | null = null;

function clearAgentLookupCache(): void {
  agentLookupCache = null;
  agentLookupBuild = null;
}

function projectListSignature(projects: Awaited<ReturnType<typeof projectStore.list>>): string {
  return projects.map((p) => `${p.id}\0${p.path}\0${p.name ?? ''}\0${p.displayName ?? ''}\0${p.orchestrator ?? ''}`).join('\x01');
}

async function findAgentAcrossProjects(agentId: string, projects?: Awaited<ReturnType<typeof projectStore.list>>): Promise<AgentLookupEntry | null> {
  const projectList = projects ?? await projectStore.list();
  const generation = agentConfig.agentConfigGeneration();
  const projectsSignature = projectListSignature(projectList);
  const now = Date.now();
  if (
    agentLookupCache
    && agentLookupCache.generation === generation
    && agentLookupCache.projectsSignature === projectsSignature
    && now - agentLookupCache.builtAt < AGENT_LOOKUP_CACHE_TTL_MS
  ) {
    return agentLookupCache.byId.get(agentId) ?? null;
  }
  let build = agentLookupBuild;
  if (!build || build.generation !== generation || build.projectsSignature !== projectsSignature) {
    const promise = (async () => {
      const byId = new Map<string, AgentLookupEntry>();
      for (const proj of projectList) {
        const durables = await agentConfig.peekDurableConfigs(proj.path);
        for (const agent of durables) {
          if (!byId.has(agent.id)) byId.set(agent.id, { config: agent, project: proj });
        }
      }
      if (agentConfig.agentConfigGeneration() === generation) {
        agentLookupCache = { generation, projectsSignature, builtAt: Date.now(), byId };
      }
      return byId;
    })().finally(() => {
      if (agentLookupBuild?.promise === promise) agentLookupBuild = null;
    });
    build = { generation, projectsSignature, promise };
    agentLookupBuild = build;
  }
  const byId = await build.promise;
  return byId.get(agentId) ?? null;
}

/**
 * findAgentAcrossProjects for phone routes and commands: the Dispatcher too
 * while it is on (#2533), with its folder as the project `__dispatcher__`.
 */
async function findMobileAgent(agentId: string): ReturnType<typeof findAgentAcrossProjects> {
  // Ordinary durable lookups do not need a second inventory read.
  const targetRun = knownQuickAgents().get(agentId);
  const localRead = localQuickRuns.has(agentId) || targetRun ? readLocalQuickProjects() : undefined;
  if (!localRead) return activeDispatcher(agentId) ?? findAgentAcrossProjects(agentId);
  const localProjects = await localRead;
  const projects = await projectStore.list();
  const durable = activeDispatcher(agentId) ?? await findAgentAcrossProjects(agentId, projects);
  if (targetRun && knownQuickAgents().get(agentId) !== targetRun) {
    if (localQuickRuns.delete(agentId)) untrackQuickAgent(agentId);
    return durable;
  }
  reconcileLocalQuickAgents(localProjects.filter((local) => projects.some((project) => project.id === local.id && project.path === local.path)));
  return durable;
}

/** The Dispatcher's folder is no git repo: git routes for `__dispatcher__` say so instead of project_not_found. */
function refuseDispatcherGit(ctx: AnnexRouteContext, projectId: string): boolean {
  if (!isDispatcherProjectId(projectId)) return false;
  sendJson(ctx.res, 409, { error: 'not_git_repo' });
  return true;
}

// ---------------------------------------------------------------------------
// Controller terminals (#2476)
// ---------------------------------------------------------------------------

/**
 * Where a controller's shell opens, scoped like the desktop's Terminal tab
 * (resolveChromeScope): the project root, or an agent's worktree when it has
 * one. A quick agent opens in the folder it runs in. Null for an agent that
 * is not in `project`.
 */
async function resolveShellCwd(project: { path: string }, agentId?: string): Promise<string | null> {
  if (!agentId) return project.path;
  const durable = (await agentConfig.listDurable(project.path)).find((d) => d.id === agentId);
  if (durable) return durable.worktreePath || project.path;
  const registration = agentRegistry.get(agentId);
  if (registration && registration.projectPath === project.path) return registration.cwd || project.path;
  return null;
}

function sendPtyError(ws: WebSocket, op: string, message: string, target: { sessionId?: string; agentId?: string }, code?: string): void {
  safeSend(ws, JSON.stringify({ type: 'error', payload: { message, op, ...(code !== undefined && { code }), ...target } }));
}

/**
 * Whether a socket may still act, after an await in one of its control
 * frames: its peer is still paired as it was (#3613). A reverse subscription
 * must also still be open; a direct socket that only disconnected keeps the
 * behaviour it always had (its spawn or wake still completes).
 */
function controlStillAllowed(ws: WebSocket): boolean {
  if (reverseSockets.has(ws)) return socketStillPaired(ws);
  if (wsAuthTypes.get(ws) !== 'mtls') return false;
  const fingerprint = wsPeerFingerprints.get(ws);
  // Also after an await: a same-certificate re-pair replaces the pairing this socket was admitted under.
  return !!fingerprint && admittedPairingCurrent(ws) && authorize({ fingerprint, pin: wsPeerPins.get(ws), via: 'direct' }, authorizerDeps).ok;
}

/**
 * The same check as a fence for the services' own awaits: `killAgent`'s
 * `beforeStop` and `spawnAgent`'s `beforeCreate` run it after theirs (an
 * orchestrator lookup, a provider check), just before they act, and throwing
 * stops them there.
 */
function controlFence(ws: WebSocket): () => void {
  return () => { if (!controlStillAllowed(ws)) throw new Error('authorization_revoked'); };
}

/** Async lifecycle frames (spawn, wake, kill, shell spawn) one socket may have running at once; more are answered `busy`. */
const MAX_LIFECYCLE_IN_FLIGHT = 16;
const lifecycleInFlight = new WeakMap<WebSocket, number>();

/** Runs `work` for `ws` if it has a lifecycle slot free, holding it until the work settles. */
function withLifecycleSlot(ws: WebSocket, op: string, work: () => Promise<unknown>, refusal: Record<string, unknown> = {}): void {
  const running = lifecycleInFlight.get(ws) ?? 0;
  if (running >= MAX_LIFECYCLE_IN_FLIGHT) {
    safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'busy', op, ...refusal } }));
    return;
  }
  lifecycleInFlight.set(ws, running + 1);
  let done: Promise<unknown>;
  try { done = work(); } catch (err) { done = Promise.reject(err); } // telemetry-exempt: settled and logged by the caller's own catch
  void done.catch((): undefined => undefined).finally(() => {
    const left = (lifecycleInFlight.get(ws) ?? 1) - 1;
    if (left > 0) lifecycleInFlight.set(ws, left);
    else lifecycleInFlight.delete(ws);
  });
}

/**
 * A shell another controller spawned: private to it, like its output. A
 * detached shell (#3843) is nobody's until its device reattaches.
 */
function isOtherControllersShell(ws: WebSocket, id: string): boolean {
  if (detachedShells.has(id)) return true;
  const owner = shellOwners.get(id);
  return owner !== undefined && owner !== ws;
}

/**
 * The paired device a control socket speaks for: its certificate fingerprint and pin.
 * `via` is how it reached this machine: its own /ws, or a reverse subscription over a
 * connection this machine opened (#3613). It picks the authorization a detached shell is
 * fenced by; ownership is the device itself, whichever route it comes back on.
 */
interface ShellDevice { fingerprint: string; pin: string | undefined; via?: 'direct' | 'reverse'; incarnation?: string }

function deviceOf(ws: WebSocket): ShellDevice | null {
  if (wsAuthTypes.get(ws) !== 'mtls') return null;
  const fingerprint = wsPeerFingerprints.get(ws);
  return fingerprint ? { fingerprint, pin: wsPeerPins.get(ws), via: reverseSockets.has(ws) ? 'reverse' : 'direct', ...(wsPeerIncarnations.get(ws) && { incarnation: wsPeerIncarnations.get(ws) }) } : null;
}

/** Whether `device` is still allowed here, as it came: a closed socket's own state plays no part. */
function deviceStillAllowed(device: ShellDevice): boolean {
  // Admitted under a saved pairing that has since ended or been replaced: never again, even by the same certificate.
  if (device.incarnation && device.incarnation !== pairingIncarnationNow(device.fingerprint)) return false;
  return authorize({ fingerprint: device.fingerprint, pin: device.pin, via: device.via ?? 'direct' }, authorizerDeps).ok;
}

/**
 * The same device, pairing and certificate alike: a session id alone never is (#3843).
 * Both sides must name a certificate: two unknown pins are not a match.
 */
function sameDevice(a: ShellDevice | null, b: ShellDevice | null): boolean {
  return !!a && !!b && !!a.fingerprint && !!a.pin && !!b.pin && a.fingerprint === b.fingerprint && a.pin === b.pin
    && (a.incarnation ?? '') === (b.incarnation ?? '');
}

/**
 * A controller's shell whose connection dropped (#3843): kept running, private,
 * with its output going only to the PTY's own bounded buffer, for
 * SHELL_REATTACH_GRACE_MS. Only `pty:reattach-shell` from the same paired device
 * takes it back.
 */
interface DetachedShell { device: ShellDevice; deadline: number; timer: ReturnType<typeof setTimeout> }
const detachedShells = new Map<string, DetachedShell>();
// Local terminal input refuses a controller's shell, attached, claimed or waiting for its device; a local
// terminal that replaces one ends the controller's claim as the shell's exit would.
registerControllerShells({ has: (id) => shellOwners.has(id) || detachedShells.has(id), end: (id, exitCode) => { endShellClaim(id, exitCode); } });
/** How long a detached shell waits for its device. Advertised as `shellReattach.graceSeconds`. */
const SHELL_REATTACH_GRACE_MS = 5 * 60_000;
/** Why a device's detached shell ended, so its reattach is told rather than answered not found. Bounded and short-lived. */
interface ShellTombstone { device: ShellDevice; code: 'session_expired' | 'session_exited'; exitCode?: number; at: number }
const shellTombstones = new Map<string, ShellTombstone>();
const SHELL_TOMBSTONE_MS = 60 * 60_000;
/** Per device, so one device's churn never turns another's expiry into not found; the total is bounded too. */
const MAX_SHELL_TOMBSTONES_PER_DEVICE = 256;
const MAX_SHELL_TOMBSTONES = 4096;
const tombstoneKey = (fingerprint: string, sessionId: string) => `${fingerprint}\n${sessionId}`;

/**
 * A controller's shell under `id` ended: a detached one leaves its device a tombstone, an attached one tells
 * its owner it exited. Either way no controller holds it any more. False when no controller held it.
 */
function endShellClaim(id: string, exitCode: number): boolean {
  const detached = undetachShell(id);
  if (detached) {
    addShellTombstone(id, { device: detached.device, code: 'session_exited', exitCode, at: Date.now() });
    return true;
  }
  const shellOwner = shellOwners.get(id);
  if (!shellOwner) return false;
  shellOwners.delete(id);
  shellReservations.delete(id);
  safeSend(shellOwner, JSON.stringify({ type: 'pty:exit', payload: { agentId: id, exitCode } }));
  return true;
}

function addShellTombstone(sessionId: string, tombstone: ShellTombstone): void {
  const key = tombstoneKey(tombstone.device.fingerprint, sessionId);
  shellTombstones.delete(key);
  shellTombstones.set(key, tombstone);
  // Oldest first: past their hour, then this device's beyond its share, then any beyond the total.
  let own = 0;
  for (const t of shellTombstones.values()) if (t.device.fingerprint === tombstone.device.fingerprint) own++;
  for (const [k, t] of shellTombstones) {
    const expired = tombstone.at - t.at >= SHELL_TOMBSTONE_MS;
    const overOwn = t.device.fingerprint === tombstone.device.fingerprint && own > MAX_SHELL_TOMBSTONES_PER_DEVICE;
    if (!expired && !overOwn && shellTombstones.size <= MAX_SHELL_TOMBSTONES) continue;
    shellTombstones.delete(k);
    if (t.device.fingerprint === tombstone.device.fingerprint) own--;
  }
}

function takeShellTombstone(device: ShellDevice, sessionId: string): ShellTombstone | undefined {
  const key = tombstoneKey(device.fingerprint, sessionId);
  const tombstone = shellTombstones.get(key);
  if (!tombstone) return undefined;
  if (!sameDevice(tombstone.device, device) || Date.now() - tombstone.at >= SHELL_TOMBSTONE_MS) {
    if (Date.now() - tombstone.at >= SHELL_TOMBSTONE_MS) shellTombstones.delete(key);
    return undefined;
  }
  return tombstone;
}

/** Holds a shell for `device` until `deadline`; at most MAX_SHELLS_PER_CONNECTION per device, the oldest ending first. */
function detachShell(sessionId: string, device: ShellDevice, deadline = Date.now() + SHELL_REATTACH_GRACE_MS): void {
  const own = [...detachedShells].filter(([, d]) => d.device.fingerprint === device.fingerprint);
  for (const [id, evicted] of own.slice(0, Math.max(0, own.length - MAX_SHELLS_PER_CONNECTION + 1))) {
    endDetachedShell(id);
    addShellTombstone(id, { device: evicted.device, code: 'session_expired', at: Date.now() });
  }
  const timer = setTimeout(() => {
    if (detachedShells.get(sessionId)?.timer !== timer) return;
    endDetachedShell(sessionId);
    addShellTombstone(sessionId, { device, code: 'session_expired', at: Date.now() });
  }, Math.max(0, deadline - Date.now()));
  timer.unref?.();
  detachedShells.set(sessionId, { device, deadline, timer });
}

/** Takes a shell out of detachment, leaving it running. */
function undetachShell(sessionId: string): DetachedShell | undefined {
  const detached = detachedShells.get(sessionId);
  if (!detached) return undefined;
  clearTimeout(detached.timer);
  detachedShells.delete(sessionId);
  return detached;
}

function endDetachedShell(sessionId: string): void {
  if (undetachShell(sessionId)) ptyManager.killShell(sessionId);
}

/** Every shell of a device whose pairing ended or was cut from the desktop, attached or detached: none waits for it (#3843). */
/** With `incarnation`: only the shells admitted under that saved pairing, sparing a newer one's. */
function endShellsOfPeer(fingerprint: string, incarnation?: string): void {
  const under = (device: ShellDevice | null | undefined) => device?.fingerprint === fingerprint && (incarnation === undefined || (device.incarnation ?? '') === incarnation);
  for (const [sessionId, detached] of [...detachedShells]) {
    if (under(detached.device)) endDetachedShell(sessionId);
  }
  for (const [sessionId, owner] of [...shellOwners]) {
    if (!under(deviceOf(owner))) continue;
    shellOwners.delete(sessionId);
    shellReservations.delete(sessionId);
    ptyManager.killShell(sessionId);
  }
  for (const [key, tombstone] of [...shellTombstones]) {
    if (under(tombstone.device)) shellTombstones.delete(key);
  }
}

/**
 * Detached shells whose device is no longer allowed here (a #3613 fence or role
 * change with no revoke or close to end them), ended on the heartbeat rather
 * than left to their grace (#3843). Such a device can't send a frame to reattach.
 */
function endUnauthorizedDetachedShells(): void {
  for (const [sessionId, { device }] of [...detachedShells]) {
    if (!deviceStillAllowed(device)) endDetachedShell(sessionId);
  }
}

/** A socket's shells, counting its device's detached ones: they come back to it on reattach. */
function shellCountFor(ws: WebSocket, except?: string): number {
  let count = 0;
  for (const [id, owner] of shellOwners) if (owner === ws && id !== except) count++;
  const device = deviceOf(ws);
  if (device) for (const [id, d] of detachedShells) if (id !== except && d.device.fingerprint === device.fingerprint) count++;
  return count;
}

/**
 * On disconnect, a paired controller's shells detach for SHELL_REATTACH_GRACE_MS
 * (#3843), whether it spoke over its own /ws or a reverse subscription (#3613).
 * They end now when the socket was closed for a removed pairing, or its device
 * is no longer allowed as it came, or Annex is stopping.
 */
function detachShellsFor(ws: WebSocket, code?: number): void {
  const device = deviceOf(ws);
  const keep = !!device && !!wss && code !== PEER_REVOKED_CLOSE_CODE && deviceStillAllowed(device);
  for (const [sessionId, owner] of [...shellOwners]) {
    if (owner !== ws) continue;
    shellOwners.delete(sessionId);
    shellReservations.delete(sessionId);
    if (keep && ptyManager.isRunning(sessionId)) detachShell(sessionId, device!);
    else ptyManager.killShell(sessionId);
  }
}

/** A claim made by `pty:reattach-shell`, still waiting for its snapshot. */
interface ShellClaim { reattach: true }
const isReattachClaim = (claim: object | undefined): claim is ShellClaim => !!claim && (claim as Partial<ShellClaim>).reattach === true;

function sendReattachError(ws: WebSocket, code: string, sessionId: string | undefined, extra: Record<string, unknown> = {}): void {
  safeSend(ws, JSON.stringify({ type: 'error', payload: { message: code, code, op: 'pty:reattach-shell', ...(sessionId !== undefined && { sessionId }), ...extra } }));
}

/**
 * `pty:reattach-shell` (#3843): the same device takes back its own shell, the
 * same PTY and process, with its screen as `pty:attach` serves one. It never
 * starts a shell. Only a device proven to be the shell's own hears anything
 * but `session_not_found`.
 *
 * Linearization: the claim is a synchronous ownership swap with a fresh token.
 * After the snapshot await the token must still be current and the device still
 * allowed; otherwise no ack. The later claim wins, and an earlier socket that
 * held it is told `session_in_use` and gets no more of its output.
 */
async function handleReattachShellWs(ws: WebSocket, payload: Record<string, unknown>): Promise<void> {
  const raw = payload.sessionId;
  if (typeof raw !== 'string' || !raw || raw.length > MAX_SHELL_SESSION_ID_LENGTH) {
    // Echoed when it's a string at all: the phone routes errors by it.
    sendReattachError(ws, 'invalid_session_id', typeof raw === 'string' ? raw : undefined);
    return;
  }
  const sessionId = raw;
  const device = deviceOf(ws);
  if (!device || !controlStillAllowed(ws)) {
    // A device no longer allowed loses this shell now, rather than leaving it to its grace (#3843).
    if (device) {
      const held = shellOwners.get(sessionId);
      if (sameDevice(detachedShells.get(sessionId)?.device ?? null, device)) endDetachedShell(sessionId);
      else if (held && sameDevice(deviceOf(held), device)) {
        shellOwners.delete(sessionId);
        shellReservations.delete(sessionId);
        ptyManager.killShell(sessionId);
      }
    }
    sendReattachError(ws, 'authorization_revoked', sessionId);
    return;
  }
  const owner = shellOwners.get(sessionId);
  const detached = detachedShells.get(sessionId);
  const ownDevice = owner !== undefined ? sameDevice(deviceOf(owner), device) : !!detached && sameDevice(detached.device, device);
  if (!ownDevice || !ptyManager.isRunning(sessionId)) {
    // Another device's shell, a desktop terminal or an agent all look like nothing here.
    const tombstone = owner === undefined && !detached ? takeShellTombstone(device, sessionId) : undefined;
    if (tombstone) sendReattachError(ws, tombstone.code, sessionId, tombstone.exitCode !== undefined ? { exitCode: tombstone.exitCode } : {});
    else sendReattachError(ws, 'session_not_found', sessionId);
    return;
  }
  if (owner !== ws && shellCountFor(ws, sessionId) >= MAX_SHELLS_PER_CONNECTION) {
    sendReattachError(ws, 'too_many_shells', sessionId);
    return;
  }

  // The claim: synchronous, so of two the later one holds it.
  const previousOwner = owner;
  const previousClaim = shellReservations.get(sessionId);
  const deadline = undetachShell(sessionId)?.deadline ?? Date.now() + SHELL_REATTACH_GRACE_MS;
  const claim: ShellClaim = { reattach: true };
  shellOwners.set(sessionId, ws);
  shellReservations.set(sessionId, claim);
  // An attached socket of the same device loses it now; one still reattaching hears after its own await.
  if (previousOwner && previousOwner !== ws && !isReattachClaim(previousClaim)) sendReattachError(previousOwner, 'session_in_use', sessionId);
  // The pty:resize limits (#4409). A size outside them is ignored, as an unusable one always was: the
  // reattach goes on, the shell keeps its size and the ack reports it.
  if (isSupportedRemotePtySize({ cols: payload.cols, rows: payload.rows })) ptyManager.resize(sessionId, payload.cols as number, payload.rows as number);

  let snapshot: Awaited<ReturnType<typeof readBoundedPtyBuffer>> = null;
  let failure = TERMINAL_UNAVAILABLE;
  try {
    snapshot = await readBoundedPtyBuffer(sessionId, 'pty:reattach-shell:ack');
  } catch (err) {
    appLog('core:annex', 'error', 'pty:reattach-shell snapshot failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
    tel.exception(Object.assign(new Error('annex_shell_reattach_snapshot_failed'), { stack: undefined }), { origin: 'main', handled: true });
    failure = 'internal_error';
  }

  const current = shellOwners.get(sessionId) === ws && shellReservations.get(sessionId) === claim;
  if (!controlStillAllowed(ws)) {
    // Revoked after the claim: the shell ends, as every shell of a removed pairing does.
    if (current) {
      shellOwners.delete(sessionId);
      shellReservations.delete(sessionId);
      ptyManager.killShell(sessionId);
    }
    sendReattachError(ws, 'authorization_revoked', sessionId);
    return;
  }
  if (!current) {
    // Superseded by a later claim, or the shell ended (its pty:exit already went to this socket).
    sendReattachError(ws, ptyManager.isRunning(sessionId) ? 'session_in_use' : 'session_exited', sessionId);
    return;
  }
  // Disconnected meanwhile: its close handler already detached the shell.
  if (ws.readyState !== WebSocket.OPEN) return;
  if (!snapshot) {
    // Back to waiting for its device, with the time it had left.
    shellOwners.delete(sessionId);
    shellReservations.delete(sessionId);
    detachShell(sessionId, device, deadline);
    sendReattachError(ws, failure, sessionId);
    return;
  }
  shellReservations.set(sessionId, {});
  const { data, seq, cols, rows, scrollbackLines } = snapshot;
  safeSend(ws, JSON.stringify({ type: 'pty:reattach-shell:ack', payload: {
    sessionId, cwd: ptyManager.getShellCwd(sessionId), buffer: data, outputSeq: seq,
    ...(cols !== undefined && rows !== undefined && { cols, rows }),
    ...(scrollbackLines !== undefined && { scrollbackLines }),
  } }));
}

async function handleSpawnShellWs(ws: WebSocket, payload: Record<string, unknown>): Promise<void> {
  const op = 'pty:spawn-shell';
  // Capture pairing at entry before any await so one immutable pairing feeds every fence (#4935, #4669).
  const peerFingerprint = wsPeerFingerprints.get(ws);
  const pairing = peerFingerprint ? humanPairings.capture(peerFingerprint) : null;
  const shellAuthorized = () => controlStillAllowed(ws) && (!pairing || pairing.current());
  const sessionId = payload.sessionId;
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > MAX_SHELL_SESSION_ID_LENGTH) {
    sendPtyError(ws, op, 'invalid_session_id', {});
    return;
  }
  // A shell can't take an id that is or could be an agent's, a Dispatcher's or a helper's, in any project:
  // it would answer for that id's terminal and receive what is sent to the agent (#5685). Checked
  // here, again before the claim, and inside the spawn.
  const namesAgentNow = () => trackedQuickAgents.has(sessionId) || !!activeDispatcher(sessionId)
    || controllerShellIdentity.shellIdNamesKnownAgent(sessionId);
  if (namesAgentNow() || await controllerShellIdentity.shellIdMayNameAgent(sessionId)) {
    sendPtyError(ws, op, 'session_in_use', { sessionId });
    return;
  }
  const projectId = payload.projectId;
  const agentId = typeof payload.agentId === 'string' && payload.agentId ? payload.agentId : undefined;
  const rawWorktreeId = payload.worktreeId;
  if (rawWorktreeId !== undefined) {
    if (agentId !== undefined) {
      sendPtyError(ws, op, 'git_target_conflict', { sessionId });
      return;
    }
    if (!isValidRemoteWorktreeId(rawWorktreeId)) {
      sendPtyError(ws, op, 'invalid_worktree_id', { sessionId });
      return;
    }
    if (typeof projectId === 'string' && isDispatcherProjectId(projectId)) {
      sendPtyError(ws, op, 'not_git_repo', { sessionId });
      return;
    }
  }
  const worktreeId = typeof rawWorktreeId === 'string' ? rawWorktreeId : undefined;
  // A spawn is never a reattach (#3843): over its own device's detached shell it replaces it, as over its own
  // attached one, so a phone that doesn't reattach still gets a shell. Another device's stays in use.
  const detached = detachedShells.get(sessionId);
  const device = deviceOf(ws);
  if (detached && sameDevice(detached.device, device)) endDetachedShell(sessionId);
  if (device) shellTombstones.delete(tombstoneKey(device.fingerprint, sessionId));
  const owner = shellOwners.get(sessionId);
  // Spawning over a live session kills it, so only a controller's own shell may be replaced.
  if (owner ? owner !== ws : ptyManager.isRunning(sessionId)) {
    sendPtyError(ws, op, 'session_in_use', { sessionId });
    return;
  }
  if (!owner && shellCountFor(ws) >= MAX_SHELLS_PER_CONNECTION) {
    sendPtyError(ws, op, 'too_many_shells', { sessionId });
    return;
  }
  // The Dispatcher's folder too while it is on (#2533): a shell there, as for any agent's folder.
  const project = dispatcherShellProject(projectId) ?? (typeof projectId === 'string' ? await findProjectById(projectId) : undefined);
  if (!shellAuthorized()) {
    sendPtyError(ws, op, 'authorization_revoked', { sessionId });
    return;
  }
  if (!project) {
    sendPtyError(ws, op, 'project_not_found', { sessionId });
    return;
  }
  let cwd: string | null;
  if (worktreeId) {
    try {
      cwd = await resolveConfinedWorktreeById(project.path, worktreeId, { carryPrefix: true, requireExistingPrefix: true });
    } catch (err) {
      if (!shellAuthorized()) {
        sendPtyError(ws, op, 'authorization_revoked', { sessionId });
        return;
      }
      if (err instanceof GitTargetError) {
        sendPtyError(ws, op, err.message, { sessionId });
        return;
      }
      appLog('core:annex', 'warn', 'Remote worktree shell resolution failed', { meta: boundedErrorMeta(err) });
      sendPtyError(ws, op, 'git_worktree_unavailable', { sessionId });
      return;
    }
    if (!shellAuthorized()) {
      sendPtyError(ws, op, 'authorization_revoked', { sessionId });
      return;
    }
    if (typeof projectId === 'string') {
      const currentProject = await findProjectById(projectId);
      if (!shellAuthorized()) {
        sendPtyError(ws, op, 'authorization_revoked', { sessionId });
        return;
      }
      if (!currentProject || currentProject.path !== project.path) {
        sendPtyError(ws, op, 'git_target_changed', { sessionId });
        return;
      }
    }
  } else {
    cwd = await resolveShellCwd(project, agentId);
    if (!cwd) {
      if (!shellAuthorized()) {
        sendPtyError(ws, op, 'authorization_revoked', { sessionId });
        return;
      }
      sendPtyError(ws, op, 'agent_not_found', { sessionId });
      return;
    }
  }
  // An agent may have taken the id meanwhile, or its inventory stopped being readable.
  const agentIdTaken = namesAgentNow() || await controllerShellIdentity.shellIdMayNameAgent(sessionId);
  // The checks above awaited: the controller may have lost its access meanwhile (#3613).
  if (!shellAuthorized()) {
    sendPtyError(ws, op, 'authorization_revoked', { sessionId });
    return;
  }
  if (agentIdTaken) {
    sendPtyError(ws, op, 'session_in_use', { sessionId });
    return;
  }
  // ...and a second spawn for the same id may have taken it,
  const current = shellOwners.get(sessionId);
  // Only this controller's own shell may be running under the id now; anything that starts later isn't its to replace.
  const wasRunning = ptyManager.isRunning(sessionId);
  if (current ? current !== ws : wasRunning) {
    sendPtyError(ws, op, 'session_in_use', { sessionId });
    return;
  }
  // ...or others for other ids may have used up its shells: counted again now, just before it's owned.
  if (!current && shellCountFor(ws) >= MAX_SHELLS_PER_CONNECTION) {
    sendPtyError(ws, op, 'too_many_shells', { sessionId });
    return;
  }
  // Owned before it starts, so its first output already goes to this controller only.
  shellOwners.set(sessionId, ws);
  const reservation = {};
  shellReservations.set(sessionId, reservation);
  // Checked again inside the spawn, after its cwd check and just before anything under this id is
  // replaced or started (#3613). A shell is its controller's own: unlike an agent spawn, it doesn't go on
  // once the controller has left, and never once its claim is gone (closed, or the id claimed again).
  const projects = projectStore.projectRegistryMutationState();
  const beforeSpawn = () => {
    if (!shellAuthorized()) throw new Error('authorization_revoked');
    if (ws.readyState !== WebSocket.OPEN || shellOwners.get(sessionId) !== ws || shellReservations.get(sessionId) !== reservation) {
      throw new Error('session_not_owned');
    }
    // What's in memory now, and no project added or removed since the full check.
    const projectsNow = projectStore.projectRegistryMutationState();
    if (namesAgentNow() || projectsNow.pending || projectsNow.generation !== projects.generation) throw new Error('session_in_use');
    // A terminal started under the id while this one waited (a local one, say) is left alone, and not claimed.
    if (!wasRunning && ptyManager.isRunning(sessionId)) {
      shellOwners.delete(sessionId);
      shellReservations.delete(sessionId);
      throw new Error('session_in_use');
    }
  };
  try {
    await ptyManager.spawnShell(sessionId, cwd, { beforeSpawn });
  } catch (err) {
    if (shellOwners.get(sessionId) === ws && shellReservations.get(sessionId) === reservation && !ptyManager.isRunning(sessionId)) {
      shellOwners.delete(sessionId);
      shellReservations.delete(sessionId);
    }
    sendPtyError(ws, op, err instanceof Error ? err.message : 'spawn_failed', { sessionId });
    return;
  }
  if (ws.readyState !== WebSocket.OPEN) {
    // The controller left while the shell started; its close handler ran too early to end it.
    const current = shellOwners.get(sessionId);
    if (current === undefined || current === ws) {
      shellOwners.delete(sessionId);
      shellReservations.delete(sessionId);
      // Its close handler may have detached it: never acked, it isn't the phone's to reattach.
      undetachShell(sessionId);
      ptyManager.killShell(sessionId);
    }
    return;
  }
  const ackPayload = worktreeId
    ? { sessionId, cwd: redactHomePath(cwd), worktreeId }
    : { sessionId, cwd };
  safeSend(ws, JSON.stringify({ type: 'pty:spawn-shell:ack', payload: ackPayload }));
}

function handleCloseShellWs(ws: WebSocket, payload: Record<string, unknown>): void {
  const sessionId = payload.sessionId;
  // Its own device's detached shell can be closed without reattaching first (#3843).
  if (typeof sessionId === 'string' && sameDevice(detachedShells.get(sessionId)?.device ?? null, deviceOf(ws))) {
    endDetachedShell(sessionId);
    safeSend(ws, JSON.stringify({ type: 'pty:close:ack', payload: { sessionId } }));
    return;
  }
  if (typeof sessionId !== 'string' || shellOwners.get(sessionId) !== ws) {
    sendPtyError(ws, 'pty:close', 'session_not_found', typeof sessionId === 'string' ? { sessionId } : {});
    return;
  }
  shellOwners.delete(sessionId);
  shellReservations.delete(sessionId);
  ptyManager.killShell(sessionId);
  safeSend(ws, JSON.stringify({ type: 'pty:close:ack', payload: { sessionId } }));
}

/** A terminal-mode agent's own PTY: its screen now; live `pty:data` follows by broadcast. */
async function handleAttachWs(ws: WebSocket, payload: Record<string, unknown>): Promise<void> {
  const op = 'pty:attach';
  const agentId = payload.agentId;
  if (typeof agentId !== 'string' || !agentId) {
    sendPtyError(ws, op, 'agent_not_found', {});
    return;
  }
  if (getAgentExecutionMode(agentId) !== 'pty') {
    sendPtyError(ws, op, 'agent_not_terminal', { agentId });
    return;
  }
  // Shells are not agents: a desktop terminal or another controller's shell stays private.
  if (!ptyManager.isRunning(agentId) || ptyManager.getShellCwd(agentId) !== undefined) {
    sendPtyError(ws, op, 'agent_not_running', { agentId });
    return;
  }
  const snapshot = await readBoundedPtyBuffer(agentId, 'pty:attach:ack');
  if (!snapshot) {
    sendPtyError(ws, op, TERMINAL_UNAVAILABLE, { agentId });
    return;
  }
  const { data, seq, cols, rows, scrollbackLines } = snapshot;
  safeSend(ws, JSON.stringify({ type: 'pty:attach:ack', payload: {
    agentId, buffer: data, outputSeq: seq, ...(cols !== undefined && rows !== undefined && { cols, rows }),
    ...(scrollbackLines !== undefined && { scrollbackLines }),
  } }));
}

// ---------------------------------------------------------------------------
// Permission response (Issue 4)
// ---------------------------------------------------------------------------

/** Whether a queued request's own agent is a Dispatcher helper; unreadable ownership counts as one. */
async function isDispatcherHelperRequest(agentId: string): Promise<boolean> {
  try {
    return (await mobileDispatcherHelpers.dispatcherHelperIdentity(liveChatSessionId)).ids.has(agentId);
  } catch (err) {
    // telemetry-exempt: the allow is refused as for a helper; deny still settles it.
    appLog('core:annex', 'warn', 'Dispatcher helper identity unreadable', { meta: boundedErrorMeta(err) });
    return true;
  }
}

async function handlePermissionResponse(
  ctx: AnnexRouteContext,
  agentId: string,
  body: Record<string, unknown>,
): Promise<void> {
  const { req, res, mobilePrincipal: principal } = ctx;
  const decision = body.decision as string | undefined;
  const requestId = body.requestId as string | undefined;

  if (!decision || (decision !== 'allow' && decision !== 'deny')) {
    sendJson(res, 400, { error: 'invalid_decision' });
    return;
  }

  if (!requestId) {
    sendJson(res, 400, { error: 'missing_request_id' });
    return;
  }

  const scoped = permissionQueue.installationPrompt(agentId, requestId, principal);
  if (scoped !== undefined) {
    const pairing = captureRoutePairing(ctx);
    const authorized = () => !!principal && principal === ctx.principal?.fingerprint && !!pairing?.current()
      && !isRefusal(ctx.reauthorize()) && stillAuthorized(ctx.principal, authorizerDeps);
    if (!scoped || !authorized() || !scoped.current()) {
      sendJson(res, 404, { error: 'request_not_found' });
      return;
    }
    if (decision === 'allow' && incompleteInstallationPrompt(scoped.request)) {
      sendJson(res, 409, { error: 'incomplete_representation', message: 'This approval cannot be completed on this viewer.' });
      return;
    }
    if (!scoped.decide(decision, authorized)) {
      sendJson(res, 404, { error: 'request_not_found' });
      return;
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  // A frame this came from left out most of a large input, so it can't be approved from here.
  const queued = permissionQueue.listPending().find((p) => p.requestId === requestId);
  const truncated = !!queued && !!boundToolInput(queued.toolInput).toolInputTruncated;
  // A Dispatcher helper's cut request is never allowed remotely, whatever was reviewed: its whole input isn't served (#5685).
  if (decision === 'allow' && queued && truncated) {
    const helper = await isDispatcherHelperRequest(queued.agentId);
    // Ownership reads can outlast this request's authorization, whichever identity they return.
    const recheck = ctx.reauthorize();
    if (isRefusal(recheck)) {
      logRefusedPeer('rest', recheck, req.socket.remoteAddress);
      sendJson(res, recheck.status, { error: recheck.error, message: recheck.message });
      return;
    }
    if (helper) {
      sendJson(res, 409, { error: 'incomplete_representation' });
      return;
    }
  }
  if (decision === 'allow' && queued && truncated
    && !wasReviewed(principal, mobileCommands.epoch, queuedPermissionReview(queued), typeof body.reviewedDigest === 'string' ? body.reviewedDigest : undefined)) {
    sendJson(res, 409, { error: 'incomplete_representation' });
    return;
  }

  // The agentId comes from the request path — bind the resolution to it so a
  // client can't resolve another agent's pending request by requestId alone.
  const result = permissionQueue.resolvePermissionDetailed(requestId, decision, {
    expectedAgentId: agentId,
    source: 'annex',
  });
  if (result.status === 'rejected') {
    const httpStatus = result.reason === 'agent_mismatch' ? 403 : 404;
    sendJson(res, httpStatus, {
      error: result.reason === 'agent_mismatch' ? 'agent_mismatch' : 'request_not_found',
    });
    return;
  }

  // Broadcast confirmation
  broadcastAndBuffer('permission:response', {
    requestId,
    agentId,
    decision,
  });

  // Clear the needs_permission detailed status
  if (decision === 'allow' || decision === 'deny') {
    const current = detailedStatusCache.get(agentId);
    if (current?.state === 'needs_permission') {
      detailedStatusCache.delete(agentId);
    }
  }

  sendJson(res, 200, { ok: true, requestId, decision });
}

// ---------------------------------------------------------------------------
// Pairing-port request handler (plain HTTP, unauthenticated)
// ---------------------------------------------------------------------------

async function handlePairingRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = req.url || '/';
  const method = req.method || 'GET';

  const origin = req.headers.origin || '';
  if (isAllowedCorsOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  if (method === 'OPTIONS') {
    const auth = authenticatePeer(req.socket);
    if (!isRefusal(auth)) { rememberClientHeader(req, auth.fingerprint, auth.principal.pin); serverClientHeader(res); }
    res.writeHead(204);
    res.end();
    return;
  }

  // GET /api/v1/identity — public identity info
  if (method === 'GET' && url === '/api/v1/identity') {
    const identity = annexIdentity.getPublicIdentity();
    if (!identity) {
      sendJson(res, 503, { error: 'identity_not_ready' });
      return;
    }
    const settings = annexSettings.getSettings();
    sendJson(res, 200, {
      alias: settings.alias,
      icon: settings.icon,
      color: settings.color,
      fingerprint: identity.fingerprint,
      publicKey: identity.publicKey,
    });
    return;
  }

  // Pairing over plain HTTP is gone: it changes nothing, and says how to pair instead.
  if (method === 'POST' && url === '/pair') {
    recordPairServed(Date.now(), 'invalid_request');
    // An older client sends the PIN here in the clear. That PIN is replaced, so it can't be used on TLS.
    try {
      const sent = parseJsonBody((await readCappedBody(req, PLAIN_PAIR_BODY_MAX_BYTES)).toString());
      if (sent && typeof sent.pin === 'string' && comparePins(sent.pin, currentPin)) rotatePin('exposed');
    } catch { /* telemetry-exempt: too large or unreadable; the answer is the same */
      req.resume();
    }
    sendJson(res, 410, {
      error: 'update_required',
      message: 'This computer only pairs over a secure connection. Update Clubhouse on the other device, then pair using this computer\'s pairing link.',
    });
    return;
  }

  sendJson(res, 404, { error: 'not_found' });
}

/** An older client's pairing body is a few hundred bytes. */
const PLAIN_PAIR_BODY_MAX_BYTES = 16 * 1024;

const PAIR_MESSAGES = {
  invalid_pin: "That code doesn't match. Check the code in this computer's Annex settings and try again.",
  pin_expired: "That code has expired. Use the current code from this computer's Annex settings.",
  pin_used: "That code was already used. Show a new code in this computer's Annex settings and try again.",
  peer_already_paired: 'This device is already paired here with a different certificate. Remove it in Annex settings on this computer, then pair again.',
  pairing_paused: "Pairing is paused after too many wrong codes. Allow pairing again in this computer's Annex settings.",
  client_certificate_required: 'Pairing needs the device certificate that matches its identity.',
} as const;

/** A phone or tablet's icon, as phones send at pairing. */
const PHONE_ICON = /phone|pad|tablet|mobile/i;

/** Phones send `pairingMode`, and older ones a phone or tablet icon; Clubhouse desktops send neither. */
function sentByPhone(body: Record<string, unknown>): boolean {
  return body.pairingMode !== undefined || (typeof body.icon === 'string' && PHONE_ICON.test(body.icon));
}

/**
 * The kind of device a controller is, as the audit names its commands (#3205):
 * a network member said when it joined; a session pairing is a phone's; a
 * one-to-one pairing goes by the icon it paired with, as pairing does.
 */
function controllerSurface(peer: AnnexPeer): 'mobile' | 'annex_desktop' {
  if (peer.kind) return peer.kind === 'phone' ? 'mobile' : 'annex_desktop';
  if (mobileSessionPeers.has(peer.fingerprint)) return 'mobile';
  return PHONE_ICON.test(peer.icon) ? 'mobile' : 'annex_desktop';
}

/**
 * The name to store for a device pairing with this machine (#2442). A device
 * that sends this machine's own name (an older Clubhouse Go sent the desktop's
 * name as its own) would show as "Controlled by <this Mac>", so it gets a
 * neutral name instead, as does one that sends none. Phones send `pairingMode`.
 */
export function pairedDeviceAlias(
  sent: unknown,
  own: { alias?: string; deviceName?: string },
  isPhone: boolean,
  fingerprint = '',
  /** False when re-checking a stored name for display, so each connection doesn't log. */
  log = true,
): string {
  const fallback = isPhone ? 'Phone' : 'Computer';
  const alias = typeof sent === 'string' ? sent.trim() : '';
  if (!alias) return fallback;
  const same = (name: string | undefined): boolean => !!name && name.trim().toLocaleLowerCase() === alias.toLocaleLowerCase();
  if (same(own.alias) || same(own.deviceName)) {
    if (log) appLog('core:annex', 'warn', "A pairing device sent this machine's own name; storing a neutral name", {
      meta: { fingerprint, fallback },
    });
    return fallback;
  }
  return alias;
}

/**
 * POST /pair on the main TLS port. The client shows its certificate, whose CN is
 * its identity fingerprint; that certificate is pinned. A PIN pairs one identity
 * and is then spent. A retry from the same identity and certificate while the PIN
 * would still have been live gets the same answer again, with no change.
 */
async function handleTlsPair(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const pairStartMs = Date.now();
  const pairReply = (status: number, body: Record<string, unknown>): void => {
    recordPairServed(pairStartMs, status === 200 ? 'ok' : pairResultFor(body.error as string | undefined));
    sendJson(res, status, body);
  };
  const source = req.socket.remoteAddress || 'unknown';
  if (pairingPaused) {
    req.resume();
    pairReply(429, { error: 'pairing_locked', message: PAIR_MESSAGES.pairing_paused });
    return;
  }
  const bruteCheck = annexPeers.checkBruteForce(source);

  if (!bruteCheck.allowed) {
    req.resume();
    if (bruteCheck.locked) {
      pairReply(429, { error: 'pairing_locked', message: 'Too many failed attempts. Pairing is locked.' });
    } else {
      pairReply(429, { error: 'rate_limited', retryAfterMs: bruteCheck.delayMs });
    }
    return;
  }
  // Counted now, before the body is read, so requests held open together can't all pass the check.
  // A successful pairing clears it; an answer that wasn't a guess (an expired or used PIN,
  // a device already paired) takes it back, so a real device retrying isn't locked out.
  annexPeers.recordFailedAttempt(source);
  const notAGuess = (): void => annexPeers.forgiveFailedAttempt(source);

  let raw: string;
  try {
    raw = await readBody(req);
  } catch (err) {
    recordPairServed(pairStartMs, 'invalid_request');
    if (isBodyTooLarge(err) && !res.headersSent) { refuseOversizedBody(req, res); return; }
    appLog('core:annex', 'error', 'readBody failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
    res.writeHead(400);
    res.end();
    return;
  }
  // Checked again now the body is here: requests held open together all passed the first
  // check. Nothing below awaits before a wrong PIN is counted, so at most PIN_FAILURE_LIMIT
  // wrong PINs are ever checked.
  if (pairingPaused) {
    notAGuess();
    pairReply(429, { error: 'pairing_locked', message: PAIR_MESSAGES.pairing_paused });
    return;
  }
  const body = parseJsonBody(raw);
  if (!body) { pairReply(400, { error: 'invalid_json' }); return; }
  const pin = body.pin;
  if (typeof pin !== 'string') { pairReply(400, { error: 'invalid_json' }); return; }
  if (body.pairingMode !== undefined && body.pairingMode !== 'session' && body.pairingMode !== 'persistent') {
    pairReply(400, { error: 'invalid_pairing_mode' }); return;
  }
  const sessionOnly = body.pairingMode === 'session';

  // Identity: an Ed25519 key, and a client certificate named for it.
  const socket = req.socket as tls.TLSSocket;
  const clientPublicKey = body.publicKey;
  if (typeof clientPublicKey !== 'string') {
    pairReply(400, { error: 'client_certificate_required', message: PAIR_MESSAGES.client_certificate_required }); return;
  }
  try {
    const keyObj = createPublicKey({ key: Buffer.from(clientPublicKey, 'base64'), format: 'der', type: 'spki' });
    if (keyObj.asymmetricKeyType !== 'ed25519') { pairReply(400, { error: 'invalid_public_key' }); return; }
  } catch {
    pairReply(400, { error: 'invalid_public_key' }); return;
  }
  const fingerprint = annexIdentity.computeFingerprint(clientPublicKey);
  const certFingerprint = annexTls.extractPeerCertificateFingerprint(socket);
  const certDer = annexTls.extractPeerCertificateDer(socket);
  if (!certFingerprint || !certDer || annexTls.extractPeerFingerprint(socket) !== fingerprint) {
    pairReply(400, { error: 'client_certificate_required', message: PAIR_MESSAGES.client_certificate_required }); return;
  }

  dropUnconnectedPeers();
  const pinCheck = checkPin(pin);
  if (pinCheck.kind === 'wrong') {
    pinFailures++;
    if (pinFailures >= PIN_FAILURE_LIMIT && !pairingPaused) {
      pairingPaused = true;
      appLog('core:annex', 'warn', 'Pairing paused after too many wrong PINs; it stays paused until allowed again in Settings');
      broadcastToAllWindows(IPC.ANNEX.STATUS_CHANGED, getStatus());
    }
    pairReply(409, { error: 'invalid_pin', message: PAIR_MESSAGES.invalid_pin }); return;
  }
  if (pinCheck.kind === 'expired') { notAGuess(); pairReply(410, { error: 'pin_expired', message: PAIR_MESSAGES.pin_expired }); return; }
  if (pinCheck.kind === 'spent') {
    const { spent } = pinCheck;
    if (spent.fingerprint === fingerprint && spent.certFingerprint === certFingerprint && findPairedPeer(fingerprint)?.tlsCertificateFingerprint === certFingerprint) {
      annexPeers.recordSuccessfulAttempt(source);
      rememberClientHeader(req, fingerprint, certFingerprint);
      serverClientHeader(res);
      pairReply(200, spent.response); return;
    }
    notAGuess();
    pairReply(410, { error: 'pin_used', message: PAIR_MESSAGES.pin_used }); return;
  }

  // An established pin is only replaced with proof the identity key holds the new certificate.
  const previous = findPairedPeer(fingerprint);
  const replacesPin = !!previous?.tlsCertificateFingerprint && previous.tlsCertificateFingerprint !== certFingerprint;
  if (replacesPin && !annexTls.verifyCertBinding(clientPublicKey, certDer, body.certBinding)) {
    notAGuess();
    pairReply(409, { error: 'peer_already_paired', message: PAIR_MESSAGES.peer_already_paired }); return;
  }

  annexPeers.recordSuccessfulAttempt(source);
  pinFailures = 0;
  const identity = annexIdentity.getOrCreateIdentity();
  const settings = annexSettings.getSettings();
  const now = new Date().toISOString();
  // Pairing again (same identity) stores the name it sends now, like everything else it sends.
  // A desktop (#3061) or a phone (#3062) with Annex Network on asks to join; with it on here too,
  // it's a member. A session-only pairing never joins.
  const joins = body.network === 1 && annexSettings.networkEnabled(settings) && !sessionOnly;
  // Phones send pairingMode (the contract asks them to when joining); Clubhouse desktops never do.
  const joinsAs: 'desktop' | 'phone' = body.pairingMode !== undefined || sentByPhone(body) ? 'phone' : 'desktop';
  // Its pairing into the network (#3107): the one it already has, if it says so and no removal here ends it, else
  // a new one made here; and this machine's own, which the first machine of a network starts now.
  const joinerPairing = joins ? membership.pairingForJoiner(fingerprint, membership.readPairing(body.selfPairing)) : undefined;
  const ownPairing = joins ? membership.ensureOwnPairing() : undefined;
  const pairedPeer: AnnexPeer = {
    fingerprint,
    publicKey: clientPublicKey,
    alias: pairedDeviceAlias(body.alias, settings, sentByPhone(body), fingerprint),
    icon: typeof body.icon === 'string' && body.icon ? body.icon : 'computer',
    color: typeof body.color === 'string' && body.color ? body.color : 'indigo',
    pairedAt: joinerPairing?.joinedAt ?? now,
    lastSeen: now,
    tlsCertificateFingerprint: certFingerprint,
    // It paired with us, so it controls us; as a network member each controls the other.
    role: joins ? 'member' : 'controller',
    // A member's pairing gets its id here, once: every member carries it with this join time (#3107).
    ...(joins && { kind: joinsAs, addedBy: identity.fingerprint, tlsCertificatePem: annexTls.certificatePemFromDer(certDer), pairingId: joinerPairing!.id }),
  };
  // The old certificate's sockets stop counting now (the pin no longer matches), and are cut.
  if (replacesPin) {
    closePeerSockets(fingerprint, PEER_REVOKED_CLOSE_CODE, 'peer_not_paired', true);
    networkChannel.closeFor(fingerprint);
  }
  // Pairing again ends the device's voice calls now (voice broker contract §11): a new pin, a session-only
  // re-pair and a saved one alike, not only at the next admission recheck.
  if (previous) voiceDeviceEnded(fingerprint);
  humanPairings.renew(fingerprint);
  notePairingRenewed(fingerprint);
  if (sessionOnly) { mobileSessionPeers.set(fingerprint, pairedPeer); devicesChanged(); }
  else {
    mobileSessionPeers.delete(fingerprint);
    // This machine's saved routes to it carry over for the same verified peer (#3608): its pinned certificate,
    // or a new one its identity key signed for (checked above). An entry with no pin holds them back instead.
    const stored = annexPeers.getPeer(fingerprint);
    const continuity = !!stored?.tlsCertificateFingerprint
      && (stored.tlsCertificateFingerprint === certFingerprint || (stored === previous && replacesPin));
    annexPeers.addPeer(freshSavedPairing(annexPeers.withSavedRoutes(stored, pairedPeer, continuity)));
  }
  rememberClientHeader(req, fingerprint, certFingerprint);
  serverClientHeader(res);
  if (joins && !sessionOnly) membership.noteLocalJoin(fingerprint);
  loggedRefusals.delete(fingerprint);
  broadcastToAllWindows(IPC.ANNEX.PEERS_CHANGED, annexPeers.listPeersForDisplay());

  // `token` stays for clients that read it; connections authenticate by the pinned certificate alone.
  const response = {
    token: randomUUID(),
    tlsCertificateFingerprint: annexTls.getCertificateFingerprint(),
    mobileProtocolVersion: 1,
    pairingMode: sessionOnly ? 'session' : 'persistent',
    publicKey: identity.publicKey,
    alias: settings.alias,
    icon: settings.icon,
    color: settings.color,
    fingerprint: identity.fingerprint,
    // Only for a device that asked: answers to everyone else are unchanged.
    ...(joins && { network: 1 }),
    // Its pairing, to keep as its own, and this machine's, to record it by (#3107).
    ...(joinerPairing && ownPairing && { pairing: joinerPairing, serverPairing: ownPairing }),
  };
  if (!pinReusable) {
    const pinDeadline = currentPinIssuedAt + PIN_TTL_MS;
    spentPins.push({ pin: currentPin, expiresAt: pinDeadline, fingerprint, certFingerprint, response });
    // Only a PIN pairing's new entry is dropped if it never connects, never an older one. Pairing again while it waits restarts the wait.
    if (!previous || awaitingFirstConnection.has(fingerprint)) awaitingFirstConnection.set(fingerprint, Date.now() + FIRST_CONNECTION_GRACE_MS);
    rotatePin('used');
  }
  pairReply(200, response);
}

type AnnexRouteContext = {
  /** Reverse request cancellation, independent of the response deadline. */
  signal?: AbortSignal;
  /** Original recovery scope captured before reverse dispatch's async work. */
  assertRecoveryCurrent?: () => void;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: string;
  method: string;
  requireMtls: () => boolean;
  /** Who is asking, as authorized when the request arrived (#3613). */
  principal: AnnexPrincipal;
  /** The authorizer's answer for `principal` now, on the same connection. */
  reauthorize: () => PeerAuthResult;
  /** `principal.fingerprint`, the name the routes have always used. */
  mobilePrincipal?: string;
  /**
   * Reverse requests only (#3613 P3): work the route goes on doing after it
   * returns, such as a body callback. The requester's slot is held until it settles.
   */
  trackOperation?: (operation: Promise<unknown>) => void;
};

type AnnexHttpRoute = {
  responseClass?: 'pairing-recovery' | 'guarded-group-write';
  method: string;
  pattern: RegExp;
  handler: ((ctx: AnnexRouteContext, match: RegExpMatchArray) => Promise<void>) & { privateRead?: true };
};

/** Unexpected host failures must settle both transports without rewriting a committed answer. */
function failRouteRequest(ctx: AnnexRouteContext, error: unknown): void {
  appLog('core:annex', 'error', 'Annex route handler failed', {
    meta: { method: ctx.method, error: error instanceof Error ? error.message : String(error) },
  });
  const { res } = ctx;
  if (res.writableEnded || res.destroyed) return;
  // A partial response cannot become JSON or change status. Close it as incomplete.
  if (res.headersSent) { res.destroy(); return; }
  sendJson(res, 500, { error: 'internal_error' });
}

async function dispatchRoute(ctx: AnnexRouteContext, route: AnnexHttpRoute, match: RegExpMatchArray): Promise<void> {
  try {
    await route.handler(ctx, match);
  } catch (error) {
    failRouteRequest(ctx, error);
  }
}

async function handleAnnexStatusRoute(ctx: AnnexRouteContext): Promise<void> {
  if (ctx.requireMtls()) return;
  if (!agentCallPeer(ctx)) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
  const query = new URL(ctx.url, 'http://annex').searchParams;
  if ([...query.keys()].some((key) => key !== 'debug') || (query.has('debug') && query.get('debug') !== '1')) {
    sendJson(ctx.res, 400, { error: 'invalid_arguments' }); return;
  }
  const { getAnnexStatus } = await import('./annex-status');
  if (ctx.requireMtls()) return;
  if (!agentCallPeer(ctx)) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
  sendJson(ctx.res, 200, getAnnexStatus({ debug: query.get('debug') === '1' }));
}



async function handleStatusRoute(ctx: AnnexRouteContext): Promise<void> {
  const { res } = ctx;
  const settings = annexSettings.getSettings();
  const projects = await projectStore.list();
  let agentCount = 0;
  for (const p of projects) {
    const durables = await agentConfig.listDurable(p.path);
    agentCount += durables.filter((d) => !isDisposedAgent(d) && !d.controllerHelper).length;
  }
  sendJson(res, 200, {
    version: '1',
    deviceName: settings.deviceName,
    agentCount,
    orchestratorCount: getAvailableOrchestrators().length,
  });
}

async function handleProjectsRoute(ctx: AnnexRouteContext): Promise<void> {
  sendJson(ctx.res, 200, await projectStore.list());
}

async function handleProjectAgentsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const projectId = decodeURIComponent(match[1]);
  const project = await findProjectById(projectId);
  if (!project) {
    sendJson(ctx.res, 404, { error: 'project_not_found' });
    return;
  }
  const durables = (await agentConfig.listDurable(project.path)).filter((d) => !isDisposedAgent(d) && !d.controllerHelper);
  const policies = await catalogOrchestration(project.path, durables);
  sendJson(ctx.res, 200, durables.map((d) => mapDurableAgent(d, projectId, policies, project.path)));
}

/** A live chat runtime's session id, for the helper identity check. */
function liveChatSessionId(agentId: string): string | null {
  const runtime = getAgentRuntime(agentId);
  return runtime?.kind === 'chat' ? runtime.getSessionId?.() ?? null : null;
}

/**
 * Answers 404 for a Dispatcher helper's id or session id and returns true (#5685).
 * Check the device's access again before that response. Only terminal reads
 * (null target) can use the fallback when ownership is unreadable.
 * Helper identity comes from main-side ownership, never the request, and is
 * checked before any lookup or reviewed-state change. Unreadable ownership refuses too.
 */
async function refusedAsDispatcherHelper(
  res: http.ServerResponse, agentId: string, target: { sessionId?: string } | null, ctx: AnnexRouteContext,
): Promise<boolean> {
  let helper: boolean;
  try {
    const identity = await mobileDispatcherHelpers.dispatcherHelperIdentity(liveChatSessionId);
    helper = identity.ids.has(agentId) || (!!target?.sessionId && identity.sessionIds.has(target.sessionId));
  } catch (err) {
    // telemetry-exempt: refused as a helper would be; the phone sees an ordinary not-found.
    appLog('core:annex', 'warn', 'Dispatcher helper identity unreadable', { meta: boundedErrorMeta(err) });
    // A terminal route still answers for an id that is provably not a helper.
    helper = !(target === null && await knownNonHelperTerminal(agentId).catch(() => false));
  }
  if (helper && refuseIfTerminalReadRevoked(ctx)) return true;
  if (helper) sendJson(res, 404, { error: 'agent_not_found' });
  return helper;
}

/**
 * A project agent, the Dispatcher, a tracked quick agent or a shell: never a Dispatcher
 * helper, whose records live only in the helper store. Used when that store can't be read.
 */
async function knownNonHelperTerminal(id: string): Promise<boolean> {
  // A shell's id is the client's choice, so one named after a known helper proves nothing.
  if (mobileDispatcherHelpers.isKnownHelperId(id)) return false;
  return shellOwners.has(id) || detachedShells.has(id) || trackedQuickAgents.has(id) || !!await findMobileAgent(id);
}

/**
 * Whether `principal` may read terminal `id` over REST. A controller's shell
 * (attached or detached) is private to the device that spawned it, as on the
 * WebSocket, and that device reads its own to redraw it. Agent terminals and
 * desktop terminals stay readable: every controller already gets their output as
 * broadcast `pty:data` and may type into them, and a desktop controller redraws a
 * remote desktop terminal from this route.
 */
function terminalReadableBy(id: string, principal: AnnexPrincipal | undefined): boolean {
  if (!shellOwners.has(id) && !detachedShells.has(id)) return true;
  if (!principal) return false;
  const incarnation = pairingIncarnationNow(principal.fingerprint);
  const asker: ShellDevice = { fingerprint: principal.fingerprint, pin: principal.pin, ...(incarnation && { incarnation }) };
  const detached = detachedShells.get(id);
  if (detached) return sameDevice(detached.device, asker);
  const owner = shellOwners.get(id);
  return !!owner && sameDevice(deviceOf(owner), asker);
}

function refuseIfTerminalReadRevoked(ctx: AnnexRouteContext): boolean {
  const recheck = ctx.reauthorize();
  if (!isRefusal(recheck)) return false;
  logRefusedPeer('rest', recheck, ctx.req.socket.remoteAddress);
  sendJson(ctx.res, recheck.status, { error: recheck.error, message: recheck.message });
  return true;
}

/** Whether a terminal is running something other than its shell, to whoever may read its screen (#4669). */
async function handleShellBusyRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const id = decodeURIComponent(match[1]);
  if (await refusedAsDispatcherHelper(ctx.res, id, null, ctx)) return;
  if (refuseIfTerminalReadRevoked(ctx)) return;
  // Someone else's shell is answered exactly as an id with no terminal.
  sendJson(ctx.res, 200, { busy: terminalReadableBy(id, ctx.principal) && ptyManager.isShellBusy(id) });
}

async function handleAgentBufferRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const agentId = decodeURIComponent(match[1]);
  if (await refusedAsDispatcherHelper(ctx.res, agentId, null, ctx)) return;
  if (refuseIfTerminalReadRevoked(ctx)) return;
  const isControllerShell = shellOwners.has(agentId) || detachedShells.has(agentId);
  const startIncarnation = ctx.principal ? pairingIncarnationNow(ctx.principal.fingerprint) : '';
  const readable = terminalReadableBy(agentId, ctx.principal);
  // Someone else's shell is answered exactly as an id with no terminal: no screen, no sign it exists.
  let snapshot: Awaited<ReturnType<typeof readBoundedPtyBuffer>> = readable
    ? await readBoundedPtyBuffer(agentId, 'pty:buffer')
    : await Promise.resolve(ptyManager.unknownBufferSnapshot());
  if (refuseIfTerminalReadRevoked(ctx)) return;
  // A retired pairing's screen stays private even if its shell claim ended during the read.
  if (readable && (isControllerShell || shellOwners.has(agentId) || detachedShells.has(agentId))
    && (!ctx.principal || pairingIncarnationNow(ctx.principal.fingerprint) !== startIncarnation || !terminalReadableBy(agentId, ctx.principal))) {
    snapshot = ptyManager.unknownBufferSnapshot();
  }
  if (!snapshot) {
    sendJson(ctx.res, 503, { error: TERMINAL_UNAVAILABLE });
    return;
  }
  const { data: buffer, seq, cols, rows, scrollbackLines } = snapshot;
  ctx.res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(buffer),
    // Headers rather than a JSON body, so older controllers still read the buffer.
    [ANNEX_BUFFER_HEADERS.seq]: String(seq),
    ...(cols !== undefined && rows !== undefined && {
      [ANNEX_BUFFER_HEADERS.cols]: String(cols),
      [ANNEX_BUFFER_HEADERS.rows]: String(rows),
    }),
    ...(scrollbackLines !== undefined && { [ANNEX_BUFFER_HEADERS.scrollbackLines]: String(scrollbackLines) }),
  });
  ctx.res.end(buffer);
}

async function handleGroupProjectPatchRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.url.includes('/bulletin/')) return;
  if (ctx.method !== 'PATCH') return;
  if (ctx.requireMtls()) return;
  const gpId = decodeURIComponent(match[1]);
  const project = await groupProjectRegistry.get(gpId);
  if (!project) {
    sendJson(ctx.res, 404, { error: 'group_project_not_found' });
    return;
  }
  readJsonBody(ctx, async (body) => {
    const fields: Record<string, unknown> = {};
    if (body.name !== undefined) fields.name = body.name;
    if (body.description !== undefined) fields.description = body.description;
    if (body.instructions !== undefined) fields.instructions = body.instructions;
    if (body.metadata !== undefined) fields.metadata = body.metadata;
    if (Object.keys(fields).length === 0) {
      sendJson(ctx.res, 400, { error: 'no_fields_to_update' });
      return;
    }
    try {
      const updated = await groupProjectHost.update(gpId, fields as any, { author: { label: 'user' } });
      if (!updated) {
        sendJson(ctx.res, 404, { error: 'group_project_not_found' });
        return;
      }
      annexEventBus.emitGroupProjectChanged('updated', updated);
      sendJson(ctx.res, 200, updated);
    } catch (err) {
      sendJson(ctx.res, 500, { error: err instanceof Error ? err.message : 'update_failed' });
    }
  });
}

async function handleGroupProjectBulletinProtectionRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const gpId = decodeURIComponent(match[1]);
  const topic = decodeURIComponent(match[2]);
  readJsonBody(ctx, async (body) => {
    const isProtected = body.isProtected as boolean;
    if (typeof isProtected !== 'boolean') {
      sendJson(ctx.res, 400, { error: 'isProtected (boolean) is required' });
      return;
    }
    try {
      await groupProjectHost.setTopicProtected(gpId, topic, isProtected, { author: { label: 'user' } });
    } catch (err) {
      sendJson(ctx.res, 400, { error: err instanceof Error ? err.message : 'protection_failed' });
      return;
    }
    sendJson(ctx.res, 200, { ok: true });
  });
}

/** Bounded controller-selected bytes only; no arbitrary host path or native dialog. */
async function handleSoundPackImportsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const principal = ctx.principal, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const owner = { host: annexIdentity.getPublicIdentity()?.fingerprint ?? '', requester: principal.fingerprint,
    pairing: JSON.stringify([principal.pin, principal.role, pairing.key]), generation: String(generation) };
  let handedOff = false;
  const current = () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current()
      || !stillAuthorized(principal, authorizerDeps) || !reverseRequestLive(ctx.req)
      || !handedOff && (ctx.req.aborted || ctx.res.destroyed || ctx.req.socket?.destroyed)) {
      throw new SoundPackImportError('sound_pack_authorization_revoked');
    }
  };
  let release: (() => void) | undefined;
  try {
    current();
    const host = soundPackImportHost();
    let result: unknown;
    if (ctx.method === 'GET') {
      result = match[1] ? host.operations.status(owner, decodeURIComponent(match[1]), current)
        : ctx.url.endsWith('/capabilities') ? await host.capabilities() : await host.catalog();
    } else {
      release = host.receive(); // Bound concurrent body buffers before any await.
      await host.requireSupported(); current();
      let raw: unknown;
      try { raw = JSON.parse((await readCappedBody(ctx.req, ctx.url.endsWith('/reviews') ? SOUND_PACK_IMPORT_LIMITS.bodyBytes : 4096)).toString('utf8')); }
      catch (error) {
        if (isBodyTooLarge(error)) sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'invalid_sound_pack_import' });
        else sendJson(ctx.res, 400, { error: 'invalid_sound_pack_import' });
        return;
      }
      current();
      if (ctx.url.endsWith('/reviews')) result = await host.operations.review(owner, raw, current);
      else {
        result = await host.operations.commit(owner, raw as SoundPackImportCommit, current, ctx.trackOperation);
        // Healthy response completion hands pending work to its original pairing/server lifetime.
        // Reverse work additionally keeps its original link/deadline and tracked request slot.
        ctx.res.once('finish', () => { handedOff = true; });
      }
    }
    current(); sendJson(ctx.res, ctx.method === 'POST' && ctx.url.endsWith('/operations') ? 202 : 200, result);
  } catch (error) {
    const code = error instanceof SoundPackImportError ? error.code : 'sound_pack_import_unavailable';
    const status = code === 'sound_pack_authorization_revoked' ? 403 : code === 'sound_pack_outcome_unknown' ? 404
      : code === 'sound_pack_import_busy' ? 429 : code === 'sound_pack_import_unavailable' ? 503 : 409;
    if (ctx.method === 'POST') sendJsonAndDrain(ctx.req, ctx.res, status, { error: code });
    else sendJson(ctx.res, status, { error: code });
  } finally { release?.(); }
}

/** Dedicated human Actions surface, independent of cross-host Action targets and the mobile command allowlist. */
async function handleHumanActionsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const principal = ctx.principal, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const owner = JSON.stringify([principal.fingerprint, principal.pin, principal.role, pairing.key, generation]);
  const current = () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current() || !stillAuthorized(principal, authorizerDeps)) throw new AnnexActionsError('action_authorization_revoked');
  };
  try {
    current();
    const { annexActions } = await import('./annex-actions-host');
    let result: unknown;
    if (ctx.method === 'POST') {
      let raw: unknown;
      try { raw = JSON.parse((await readCappedBody(ctx.req, 512 * 1024)).toString('utf8')); }
      catch (err) { sendJson(ctx.res, isBodyTooLarge(err) ? 413 : 400, { error: 'invalid_action_intent' }); return; }
      current(); result = await annexActions.submit(owner, raw, current);
    } else if (ctx.url === '/api/v1/actions/admission') result = annexActions.admission(owner, current);
    else if (ctx.url.startsWith('/api/v1/actions/history/')) result = annexActions.history(decodeURIComponent(match[1]), current);
    else if (match[1]) result = annexActions.status(owner, decodeURIComponent(match[1]), current);
    else result = await annexActions.catalog(current);
    current();
    if (Buffer.byteLength(JSON.stringify(result)) > 3 * 1024 * 1024) throw new AnnexActionsError('actions_response_too_large');
    sendJson(ctx.res, 200, result);
  } catch (err) {
    const code = err instanceof AnnexActionsError ? err.code : 'actions_unavailable';
    sendJson(ctx.res, code === 'action_authorization_revoked' ? 403 : code === 'action_outcome_unknown' ? 404 : code === 'action_intent_conflict' ? 409 : 400, { error: code });
  }
}

/** Marketplace operations are accepted once under the original paired human-surface authority.
 * Ending the submission HTTP response is not cancellation; callers query the accepted outcome. */
async function handleMarketplaceRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const principal = ctx.principal;
  const server = tlsServer; const generation = serverGeneration;
  const pairing = () => { const peer = findPairedPeer(principal.fingerprint); return JSON.stringify([peer?.pairingId, peer?.tlsCertificateFingerprint, peer?.role]); };
  const originalPairing = pairing();
  const owner = JSON.stringify([principal.fingerprint, principal.pin, principal.role, originalPairing, generation]);
  const current = () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || pairing() !== originalPairing || !stillAuthorized(principal, authorizerDeps)) throw new MarketplaceRefusal('marketplace_authorization_revoked');
  };
  try {
    current();
    if (ctx.method === 'GET') {
      const result = match[1] ? annexMarketplace.status(owner, decodeURIComponent(match[1])) : await annexMarketplace.catalog(owner, current);
      current(); sendJson(ctx.res, 200, result); return;
    }
    let body: unknown;
    try { body = JSON.parse((await readCappedBody(ctx.req, 4096)).toString('utf8')); }
    catch { sendJson(ctx.res, 400, { error: 'invalid_marketplace_intent' }); return; }
    if (ctx.requireMtls()) return;
    current();
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => k !== 'operation' && k !== 'review')) throw new MarketplaceRefusal('invalid_marketplace_intent');
    const result = await annexMarketplace.submit(owner, body as RemoteMarketplaceIntent, current);
    current(); sendJson(ctx.res, 202, result);
  } catch (error) {
    const code = error instanceof MarketplaceRefusal ? error.code : 'marketplace_host_unavailable';
    sendJson(ctx.res, code === 'marketplace_authorization_revoked' ? 403 : code === 'marketplace_outcome_unknown' ? 404 : code.includes('stale') || code.includes('expired') || code.includes('conflict') ? 409 : 400, { error: code });
  }
}

async function handleAppSettingsRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const server = tlsServer, generation = serverGeneration;
  const trust = () => { const peer = findPairedPeer(ctx.principal.fingerprint); return peer ? JSON.stringify(annexPeers.trustOf(peer)) : null; };
  const check = remoteAppSettingsFence(trust, () => !!server && tlsServer === server && serverGeneration === generation && !ctx.res.destroyed
    && !ctx.req.socket?.destroyed && reverseRequestLive(ctx.req) && ctx.reauthorize().ok);
  if (ctx.method === 'GET') { check(); sendJson(ctx.res, 200, readRemoteAppSettings()); return; }
  readJsonBody(ctx, async (body) => {
    const reqSocket = ctx.req.socket;
    const trackedSocket = resolveTrackedSocket(reqSocket);
    if (trackedSocket) {
      const existing = appSettingsShutdownGraceSockets.get(trackedSocket);
      if (existing) existing.count++;
      else appSettingsShutdownGraceSockets.set(trackedSocket, { count: 1, deferred: false });
    }
    try {
      const peer = findPairedPeer(ctx.principal.fingerprint);
      const result = await withSettingsSurface(peer ? controllerSurface(peer) : 'annex_desktop', ctx.principal.fingerprint,
        () => patchRemoteAppSettings(body, check));
      const reply = remoteAppSettingsReply(result, check);
      const grace = trackedSocket ? appSettingsShutdownGraceSockets.get(trackedSocket) : undefined;
      if (grace?.deferred && !ctx.res.headersSent && !ctx.res.destroyed) ctx.res.setHeader('Connection', 'close');
      if (!ctx.res.headersSent && !ctx.res.destroyed && !ctx.res.writableEnded) sendJson(ctx.res, reply.status, reply.body);
    } catch (error) {
      const code = error instanceof RemoteAppSettingsError ? error.code : 'settings_write_failed';
      const grace = trackedSocket ? appSettingsShutdownGraceSockets.get(trackedSocket) : undefined;
      if (grace?.deferred && !ctx.res.headersSent && !ctx.res.destroyed) ctx.res.setHeader('Connection', 'close');
      if (!ctx.res.headersSent && !ctx.res.destroyed && !ctx.res.writableEnded) {
        sendJson(ctx.res, code === 'authorization_changed' ? 403 : code === 'settings_changed' || code === 'settings_unreadable' || code === 'setting_unavailable' ? 409 : code === 'invalid_settings' ? 400 : 500, { error: code });
      }
    } finally {
      if (trackedSocket) {
        const grace = appSettingsShutdownGraceSockets.get(trackedSocket);
        if (grace) {
          grace.count--;
          const last = grace.count <= 0;
          if (last) appSettingsShutdownGraceSockets.delete(trackedSocket);
          if (grace.deferred && last) {
            const finishClose = () => {
              if (reqSocket && !reqSocket.destroyed) reqSocket.end();
              else if (!trackedSocket.destroyed) trackedSocket.end();
            };
            if (ctx.res.destroyed || ctx.res.writableFinished) finishClose();
            else ctx.res.once('finish', finishClose);
          }
        }
      }
    }
  });
}

/** One ordinary managed agent's future-helper choice. No generic native setting or template application. */
async function handleAgentHelperTemplateRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const principal = ctx.principal, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const owner = JSON.stringify([principal.fingerprint, principal.pin, principal.role, pairing.key, generation]);
  let handedOff = false;
  const current = () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current() || !stillAuthorized(principal, authorizerDeps)
      || !reverseRequestLive(ctx.req) || !handedOff && (ctx.req.aborted || ctx.res.destroyed || ctx.req.socket?.destroyed)) throw new AgentHelperTemplateError('agent_helper_template_authorization_revoked');
  };
  try {
    current(); let result: unknown;
    const operationRoute = ctx.url.startsWith('/api/v1/agent-helper-template/');
    if (operationRoute && ctx.method === 'GET') result = annexAgentHelperTemplates.status(owner, decodeURIComponent(match[1]), current);
    else if (!operationRoute && ctx.method === 'GET') result = await annexAgentHelperTemplates.read({ projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) }, current);
    else {
      let raw: unknown;
      try { raw = JSON.parse((await readCappedBody(ctx.req, AGENT_HELPER_TEMPLATE_LIMITS.bodyBytes)).toString('utf8')); }
      catch (error) { if (isBodyTooLarge(error)) sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'agent_helper_template_invalid' });
        else sendJson(ctx.res, 400, { error: 'agent_helper_template_invalid' }); return; }
      current();
      if (operationRoute) {
        const peer = findPairedPeer(principal.fingerprint)!;
        result = await withSettingsSurface(controllerSurface(peer), principal.fingerprint,
          () => annexAgentHelperTemplates.submit(owner, raw, current, ctx.trackOperation));
        ctx.res.once('finish', () => { handedOff = true; });
      } else {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !['revision', 'expected', 'value'].includes(k))) throw new AgentHelperTemplateError('agent_helper_template_invalid');
        result = await annexAgentHelperTemplates.admit(owner, { ...raw, target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) } }, current);
      }
    }
    current();
    if (Buffer.byteLength(JSON.stringify(result)) > AGENT_HELPER_TEMPLATE_LIMITS.responseBytes) throw new AgentHelperTemplateError('agent_helper_template_unavailable');
    sendJson(ctx.res, operationRoute && ctx.method === 'POST' ? 202 : 200, result);
  } catch (error) {
    const code = error instanceof AgentHelperTemplateError ? error.code : 'agent_helper_template_unavailable';
    const status = code === 'agent_helper_template_authorization_revoked' ? 403 : code === 'agent_helper_template_outcome_unknown' || code === 'agent_helper_template_target_unavailable' ? 404
      : code === 'agent_helper_template_busy' ? 429 : code === 'agent_helper_template_unavailable' ? 503 : 409;
    if (ctx.method === 'POST') sendJsonAndDrain(ctx.req, ctx.res, status, { error: code }); else sendJson(ctx.res, status, { error: code });
  }
}

/**
 * Reviewed, single-submit host operations for the native-picker alternatives (HOST-15): the same
 * authority, pairing and lifetime fences as the helper-template route. A feature supplies how a
 * request addresses its operations; the shared engine owns admission, single use and GET-only recovery.
 */
type HostOperationAction = 'view' | 'review' | 'submit' | 'status';
interface HostOperationFeature {
  prefix: string;
  reviewBytes: number;
  responseBytes: number;
  operations: {
    admit(owner: string, raw: unknown, current: () => void): Promise<unknown>;
    submit(owner: string, raw: unknown, current: () => void, track?: (work: Promise<void>) => void): Promise<unknown>;
    status(owner: string, operation: string, current: () => void): unknown;
  };
  /**
   * The read view, from the matched route. `owner` is the host-derived owner of the request (the same value admit and
   * submit take), for a kind whose view depends on who asks. A kind that does not need it ignores it.
   */
  read(match: RegExpMatchArray, current: () => void, owner?: string, asker?: string): Promise<unknown>;
  /** The review request: the body, with any target the URL carries. Refuse a body that names its own. */
  review(match: RegExpMatchArray, raw: unknown): unknown;
}
const checkpoints = createAnnexCheckpoints(() => broadcastSnapshotRefresh());
const agentIcons = createAnnexAgentIcons((target) => {
  broadcastSnapshotRefresh();
  // Phones are refreshed above; the host's own windows hold the image by file name, which a set keeps.
  broadcastToAllWindows(IPC.AGENT.ICON_CHANGED, target.agentId);
});
const folderSettings = createAnnexFolderSettings((target, value) => {
  // A plugin setting lives in a window's memory. Windows catch up now; one opened later reads storage.
  if (target.kind === 'plugin.directory') broadcastToAllWindows(IPC.PLUGIN.SETTING_SYNCED, { pluginId: target.pluginId, scope: target.scope, key: target.key, value });
});
const agentInstructions = createAnnexAgentInstructions();
const agentProviderSkills = createAnnexAgentProviderSkills();
const managedSetup = createAnnexManagedSetup();
const managedParts = createAnnexManagedParts();
const managedTemplates = createAnnexManagedTemplates();
const managedPayloads = new ManagedPayloadStaging();
const managedSkills = createAnnexManagedSkills(undefined, managedPayloads);
const managedMcps = createAnnexManagedMcps(undefined, managedPayloads);
const agentProviderMcp = createAnnexAgentProviderMcp();
const agentPermissions = createAnnexAgentPermissions();
const agentLaunchCatalog = createAnnexAgentLaunchCatalog();
// The board's own windows poll; phones catch up from a refreshed snapshot.
const groupBoard = createAnnexGroupBoard({}, { onSettled: receipt => { if (receipt.applied !== false) broadcastSnapshotRefresh(); } });
// Read-only: a scope preview has no admission, submit or status; those refuse if anything reaches them.
const groupScope = createAnnexGroupScope();
const groupDelete = createAnnexGroupDelete({}, { onSettled: receipt => { if (receipt.applied !== false) broadcastSnapshotRefresh(); } });
const groupScopeApply = createAnnexGroupScopeApply({}, { onSettled: receipt => { if (receipt.applied !== false) broadcastSnapshotRefresh(); } });
const groupScopeReadOnly = async (): Promise<never> => { throw new HostOperationError('not_supported'); };
const bodyRecord = (raw: unknown, keys: string[]): Record<string, unknown> => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !keys.includes(k))) throw new HostOperationError('invalid');
  return raw as Record<string, unknown>;
};
const HOST_OPERATION_FEATURES: Record<'managed-mcps' | 'managed-skills' | 'agent-launch-catalog' | 'managed-templates' | 'managed-parts' | 'managed-setup' | 'agent-icon' | 'folder-settings' | 'checkpoint' | 'agent-instructions' | 'agent-provider-skills' | 'agent-provider-mcp' | 'agent-permissions' | 'group-board' | 'group-scope' | 'group-scope-apply' | 'group-delete', HostOperationFeature> = {
  checkpoint: {
    prefix: CHECKPOINT_ERROR_PREFIX, reviewBytes: CHECKPOINT_LIMITS.bodyBytes, responseBytes: CHECKPOINT_LIMITS.responseBytes,
    operations: checkpoints.operations,
    read: (match, current) => checkpoints.read({ projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) }, current),
    review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'action', 'force']), target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) } }),
  },
  'agent-icon': {
    prefix: AGENT_ICON_ERROR_PREFIX, reviewBytes: AGENT_ICON_LIMITS.bodyBytes, responseBytes: HOST_OPERATION_LIMITS.responseBytes,
    operations: agentIcons.operations,
    read: (match, current) => agentIcons.read({ projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) }, current),
    review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'action', 'image']), target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) } }),
  },
  'folder-settings': {
    prefix: FOLDER_SETTING_ERROR_PREFIX, reviewBytes: FOLDER_SETTING_LIMITS.bodyBytes, responseBytes: FOLDER_SETTING_LIMITS.responseBytes,
    operations: folderSettings.operations,
    read: (_match, current) => folderSettings.read(current),
    review: (_match, raw) => bodyRecord(raw, ['target', 'revision', 'expected', 'value']),
  },
  'agent-instructions': {
    prefix: AGENT_INSTRUCTIONS_ERROR_PREFIX, reviewBytes: AGENT_INSTRUCTIONS_LIMITS.encodedBytes, responseBytes: AGENT_INSTRUCTIONS_LIMITS.encodedBytes,
    operations: agentInstructions.operations,
    read: (match, current, owner) => agentInstructions.read({ projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) }, owner ?? '', current),
    review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'content']), target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) } }),
  },
  'managed-parts': {
    prefix: MANAGED_PARTS_PREFIX, reviewBytes: MANAGED_PARTS_LIMITS.encodedBytes, responseBytes: MANAGED_PARTS_LIMITS.encodedBytes,
    operations: managedParts.operations,
    read: (match, current, owner) => managedParts.read({ projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]), ...(match[3] && { partId: decodeURIComponent(match[3]) }) }, owner ?? '', current),
    review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'action', 'draft']), target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]), ...(match[3] && { partId: decodeURIComponent(match[3]) }) } }),
  },
  'managed-skills': {
    prefix: MANAGED_SKILLS_PREFIX, reviewBytes: MANAGED_SKILL_CONTROL_BYTES, responseBytes: 2 * 1024 * 1024,
    operations: managedSkills.operations,
    read: (match, current, owner) => managedSkills.read({ projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]), ...(match[3] && { partId: decodeURIComponent(match[3]) }) }, owner ?? '', current),
    review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'action', 'stage']), target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]), ...(match[3] && { partId: decodeURIComponent(match[3]) }) } }),
  },
  'managed-mcps': {
    prefix: MANAGED_MCPS_PREFIX, reviewBytes: MANAGED_MCP_CONTROL_BYTES, responseBytes: 2 * 1024 * 1024,
    operations: managedMcps.operations,
    read: (match, current, owner) => managedMcps.read({ projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]), ...(match[3] && { partId: decodeURIComponent(match[3]) }) }, owner ?? '', current),
    review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'action', 'stage']), target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]), ...(match[3] && { partId: decodeURIComponent(match[3]) }) } }),
  },
  'managed-templates': {
    prefix: MANAGED_TEMPLATES_PREFIX, reviewBytes: MANAGED_TEMPLATES_BYTES, responseBytes: MANAGED_TEMPLATES_BYTES,
    operations: managedTemplates.operations,
    read: (match, current, owner) => managedTemplates.read(match[1] ? { templateId: decodeURIComponent(match[1]) } : {}, owner ?? '', current),
    review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'action', 'draft', 'consumers']), target: match[1] ? { templateId: decodeURIComponent(match[1]) } : {} }),
  },
  'managed-setup': {
    prefix: MANAGED_SETUP_PREFIX, reviewBytes: MANAGED_SETUP_LIMITS.encodedBytes, responseBytes: MANAGED_SETUP_LIMITS.encodedBytes,
    operations: managedSetup.operations,
    read: (match, current, owner) => managedSetup.read({ projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) }, owner ?? '', current),
    review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'setup']), target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) } }),
  },
  'agent-provider-skills': {
    prefix: AGENT_PROVIDER_SKILLS_ERROR_PREFIX, reviewBytes: AGENT_PROVIDER_SKILLS_LIMITS.encodedBytes, responseBytes: AGENT_PROVIDER_SKILLS_LIMITS.encodedBytes,
    operations: agentProviderSkills.operations,
    read: (match, current, owner) => {
      const target = { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) };
      return match[3] === undefined ? agentProviderSkills.inventory(target, owner ?? '', current)
        : agentProviderSkills.read({ ...target, name: decodeURIComponent(match[3]) }, owner ?? '', current);
    },
    review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'content']), target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]), name: decodeURIComponent(match[3]) } }),
  },
  'agent-launch-catalog': {
    prefix: LAUNCH_CATALOG_PREFIX, reviewBytes: 0, responseBytes: LAUNCH_CATALOG_LIMITS.encodedBytes,
    operations: { admit: groupScopeReadOnly, submit: groupScopeReadOnly, status: () => { throw new HostOperationError('not_supported'); } },
    read: (match, current) => agentLaunchCatalog.read({ projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) }, current),
    review: () => { throw new HostOperationError('not_supported'); },
  },
  'agent-provider-mcp': {
    prefix: AGENT_PROVIDER_MCP_ERROR_PREFIX, reviewBytes: AGENT_PROVIDER_MCP_LIMITS.encodedBytes, responseBytes: AGENT_PROVIDER_MCP_LIMITS.encodedBytes,
    operations: agentProviderMcp.operations,
    read: (match, current, owner) => agentProviderMcp.read({ projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) }, owner ?? '', current),
    review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'content']), target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) } }),
  },
  'agent-permissions': {
    prefix: AGENT_PERMISSIONS_ERROR_PREFIX, reviewBytes: AGENT_PERMISSIONS_LIMITS.encodedBytes, responseBytes: AGENT_PERMISSIONS_LIMITS.encodedBytes,
    operations: agentPermissions.operations,
    read: (match, current, owner) => agentPermissions.read({ projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) }, owner ?? '', current),
    review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'content']), target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) } }),
  },
  'group-board': {
    prefix: GROUP_BOARD_ERROR_PREFIX, reviewBytes: GROUP_BOARD_LIMITS.bodyBytes, responseBytes: GROUP_BOARD_LIMITS.responseBytes,
    operations: groupBoard.operations,
    read: (match, current, owner) => groupBoard.read({ groupProjectId: decodeURIComponent(match[1]) }, owner ?? '', current),
    review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'action', 'maxPerTopic', 'maxTotal']), target: { groupProjectId: decodeURIComponent(match[1]) } }),
  },
  'group-delete': {
    prefix: GROUP_DELETE_PREFIX, reviewBytes: GROUP_DELETE_LIMITS.bodyBytes, responseBytes: GROUP_DELETE_LIMITS.responseBytes,
    operations: groupDelete.operations,
    read: (match, current, owner, asker) => groupDelete.read({ groupProjectId: decodeURIComponent(match[1]) }, owner ?? '', asker ?? '', current),
    review: (match, raw) => ({ ...bodyRecord(raw, ['revision']), target: { groupProjectId: decodeURIComponent(match[1]) } }),
  },
  'group-scope-apply': {
    prefix: GROUP_SCOPE_APPLY_PREFIX, reviewBytes: GROUP_SCOPE_APPLY_LIMITS.bodyBytes, responseBytes: GROUP_SCOPE_APPLY_LIMITS.responseBytes,
    operations: groupScopeApply.operations,
    read: (match, current, owner, asker) => {
      const scope = match[2]?.startsWith('?') ? decodeGroupScopeQuery(match[2].slice(1)) : null;
      if (!scope) throw new HostOperationError('invalid');
      return groupScopeApply.read({ groupProjectId: decodeURIComponent(match[1]) }, scope, owner ?? '', asker ?? '', current);
    },
    review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'scope']), target: { groupProjectId: decodeURIComponent(match[1]) } }),
  },
  'group-scope': {
    prefix: GROUP_SCOPE_ERROR_PREFIX, reviewBytes: 0 /* no review row */, responseBytes: GROUP_SCOPE_LIMITS.responseBytes,
    operations: { admit: groupScopeReadOnly, submit: groupScopeReadOnly, status: () => { throw new HostOperationError('not_supported'); } },
    read: (match, current, owner, asker) => {
      const scope = match[2]?.startsWith('?') ? decodeGroupScopeQuery(match[2].slice(1)) : null;
      if (!scope) throw new HostOperationError('invalid');
      let groupProjectId: string;
      try { groupProjectId = decodeURIComponent(match[1]); } catch { throw new HostOperationError('invalid'); }
      return groupScope.read({ groupProjectId }, scope, owner ?? '', asker ?? '', current);
    },
    review: () => { throw new HostOperationError('not_supported'); },
  },
};
const hostOperationStatus = (code: string): number => /_authorization_revoked$/.test(code) ? 403
  : /_(outcome_unknown|target_unavailable)$/.test(code) ? 404 : /_busy$/.test(code) ? 429 : /_too_large$/.test(code) ? 413
    : /_(invalid|invalid_image|unsupported_image)$/.test(code) ? 400 : /_(unavailable|storage_unavailable)$/.test(code) ? 503 : 409;

type HostOperationKind = keyof typeof HOST_OPERATION_FEATURES;
/** The matched route: which kind it belongs to and what it does. Set where the route is registered, never read from the URL. */
interface HostOperationMatch {
  kind: HostOperationKind;
  action: HostOperationAction;
  /**
   * Main-only. The original paired requester receives the body only while its publication
   * assertion holds. No bulk response or completed transport replay retains these bytes.
   */
  privateRead?: true;
}
async function handleHostOperationRoute(ctx: AnnexRouteContext, match: RegExpMatchArray, route: HostOperationMatch): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const feature = HOST_OPERATION_FEATURES[route.kind];
  if (!feature || !HOST_OPERATION_ACTIONS.includes(route.action)) { ctx.req.resume(); sendJson(ctx.res, 404, { error: 'not_found' }); return; }
  const principal = ctx.principal, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const owner = JSON.stringify([principal.fingerprint, principal.pin, principal.role, pairing.key, generation]);
  let handedOff = false;
  const current = () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current() || !stillAuthorized(principal, authorizerDeps)
      || !reverseRequestLive(ctx.req) || !handedOff && (ctx.req.aborted || ctx.res.destroyed || ctx.req.socket?.destroyed)) throw new HostOperationError(`${feature.prefix}_authorization_revoked`);
  };
  try {
    current(); let result: unknown;
    const operationRoute = route.action === 'submit' || route.action === 'status';
    if (route.action === 'status') result = feature.operations.status(owner, decodeURIComponent(match[1]), current);
    else if (route.action === 'view') result = await feature.read(match, current, owner, principal.fingerprint);
    else {
      let raw: unknown;
      try { raw = JSON.parse((await readCappedBody(ctx.req, operationRoute ? 4096 : feature.reviewBytes)).toString('utf8')); }
      catch (error) {
        if (isBodyTooLarge(error)) sendJsonAndDrain(ctx.req, ctx.res, 413, { error: `${feature.prefix}_too_large` });
        else sendJson(ctx.res, 400, { error: `${feature.prefix}_invalid` });
        return;
      }
      current();
      if (operationRoute) {
        const peer = findPairedPeer(principal.fingerprint);
        if (!peer) throw new HostOperationError(`${feature.prefix}_authorization_revoked`);
        result = await withSettingsSurface(controllerSurface(peer), principal.fingerprint,
          () => feature.operations.submit(owner, raw, current, ctx.trackOperation));
        ctx.res.once('finish', () => { handedOff = true; });
      } else {
        result = await feature.operations.admit(owner, feature.review(match, raw), current);
      }
    }
    current();
    if (route.privateRead) {
      const answer = result as { data?: unknown; assertRecoveryCurrent?: () => void } | null;
      if (!answer || typeof answer.assertRecoveryCurrent !== 'function') throw new HostOperationError(`${feature.prefix}_authorization_revoked`);
      ctx.assertRecoveryCurrent = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, current, answer.assertRecoveryCurrent);
      result = answer.data;
    }
    if (Buffer.byteLength(JSON.stringify(result)) > feature.responseBytes) throw new HostOperationError(`${feature.prefix}_unavailable`);
    if (route.privateRead) sendPrivateJson(ctx.res, 200, result, ctx.assertRecoveryCurrent!);
    else sendJson(ctx.res, operationRoute && ctx.method === 'POST' ? 202 : 200, result);
  } catch (error) {
    const raw = error instanceof HostOperationError ? error.code : '';
    const code = raw.startsWith(`${feature.prefix}_`) ? raw : raw ? `${feature.prefix}_${raw}` : `${feature.prefix}_unavailable`;
    if (code === 'managed_templates_connection_read_update_required') { sendJsonAndDrain(ctx.req, ctx.res, 400, { error: code, message: 'Update Clubhouse on the other computer to change who can view connections.' }); return; }
    if (ctx.method === 'POST') sendJsonAndDrain(ctx.req, ctx.res, hostOperationStatus(code), { error: code });
    else sendJson(ctx.res, hostOperationStatus(code), { error: code });
  }
}

const HOST_OPERATION_ACTIONS: readonly HostOperationAction[] = ['view', 'review', 'submit', 'status'];
/**
 * The handler of one host-operation route-table row. The row says which kind it belongs to and what it does, so the
 * handler never infers either from the URL: a project or agent id named "operations" is only ever a view or a review.
 * A new kind adds rows to the table with this, and nothing else changes.
 */
const hostOperationRoute = (kind: HostOperationKind, action: HostOperationAction, options: { privateRead?: true } = {}) =>
  Object.assign((ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => handleHostOperationRoute(ctx, match, { kind, action, ...options }),
    options.privateRead ? { privateRead: true as const } : {});

/** Private ephemeral chunks share the original paired human owner, never a native submit route. */
const managedSkillStageRoute = (action: ManagedSkillStageAction) => Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const principal = ctx.principal, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const owner = JSON.stringify([principal.fingerprint, principal.pin, principal.role, pairing.key, generation]);
  const current = () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current() || !stillAuthorized(principal, authorizerDeps)
      || !reverseRequestLive(ctx.req) || ctx.req.aborted || ctx.res.destroyed || ctx.req.socket?.destroyed) throw new HostOperationError('managed_skills_authorization_revoked');
  };
  try {
    const answer = await dispatchManagedSkillStagingRoute(managedSkills, {
      action, target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]), ...(match[3] && { partId: decodeURIComponent(match[3]) }) },
      ...(match[4] && { session: decodeURIComponent(match[4]) }), ...(match[5] && { offset: match[5] }), readBody: limit => readCappedBody(ctx.req, limit),
    }, owner, current);
    current(); ctx.assertRecoveryCurrent = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, current, answer.assertRecoveryCurrent);
    if (Buffer.byteLength(JSON.stringify(answer.data)) > MANAGED_SKILL_CONTROL_BYTES) throw new HostOperationError('managed_skills_unavailable');
    sendPrivateJson(ctx.res, 200, answer.data, ctx.assertRecoveryCurrent);
  } catch (error) {
    // telemetry-exempt: only bounded refusals; never publish native paths, payloads or requester metadata.
    const code = error instanceof HostOperationError && error.code.startsWith('managed_skills_') ? error.code : isBodyTooLarge(error) ? 'managed_skills_too_large' : 'managed_skills_unavailable';
    if (ctx.method === 'POST') sendJsonAndDrain(ctx.req, ctx.res, hostOperationStatus(code), { error: code });
    else sendJson(ctx.res, hostOperationStatus(code), { error: code });
  }
}, { privateRead: true as const });
const managedMcpStageRoute = (action: ManagedMcpStageAction) => Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const principal = ctx.principal, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const owner = JSON.stringify([principal.fingerprint, principal.pin, principal.role, pairing.key, generation]);
  const current = () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current() || !stillAuthorized(principal, authorizerDeps)
      || !reverseRequestLive(ctx.req) || ctx.req.aborted || ctx.res.destroyed || ctx.req.socket?.destroyed) throw new HostOperationError('managed_mcps_authorization_revoked');
  };
  try {
    const answer = await dispatchManagedMcpStagingRoute(managedMcps, {
      action, target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]), ...(match[3] && { partId: decodeURIComponent(match[3]) }) },
      ...(match[4] && { session: decodeURIComponent(match[4]) }), ...(match[5] && { offset: match[5] }), readBody: limit => readCappedBody(ctx.req, limit),
    }, owner, current);
    current(); ctx.assertRecoveryCurrent = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, current, answer.assertRecoveryCurrent);
    if (Buffer.byteLength(JSON.stringify(answer.data)) > MANAGED_MCP_CONTROL_BYTES) throw new HostOperationError('managed_mcps_unavailable');
    sendPrivateJson(ctx.res, 200, answer.data, ctx.assertRecoveryCurrent);
  } catch (error) {
    // telemetry-exempt: only bounded refusals; never publish native paths, payloads or requester metadata.
    const code = error instanceof HostOperationError && error.code.startsWith('managed_mcps_') ? error.code : isBodyTooLarge(error) ? 'managed_mcps_staging_busy' : 'managed_mcps_unavailable';
    if (ctx.method === 'POST') sendJsonAndDrain(ctx.req, ctx.res, hostOperationStatus(code), { error: code });
    else sendJson(ctx.res, hostOperationStatus(code), { error: code });
  }
}, { privateRead: true as const });

/** Only the selected host's three existing helper defaults; no generic app/orchestration writer. */
async function handleHumanHelperSettingsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const principal = ctx.principal, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const owner = JSON.stringify([principal.fingerprint, principal.pin, principal.role, pairing.key, generation]);
  const current = () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current() || !stillAuthorized(principal, authorizerDeps)) throw new HelperSettingsError('helper_settings_authorization_revoked');
  };
  try {
    current(); const { annexHelperSettings } = await import('./annex-helper-settings-host');
    let result: unknown;
    if (ctx.method === 'POST') {
      let raw: unknown;
      try { raw = JSON.parse((await readCappedBody(ctx.req, 4096)).toString('utf8')); }
      catch (err) { sendJson(ctx.res, isBodyTooLarge(err) ? 413 : 400, { error: 'invalid_helper_settings_intent' }); return; }
      current();
      const peer = findPairedPeer(principal.fingerprint)!;
      result = await withSettingsSurface(controllerSurface(peer), undefined, () => annexHelperSettings.submit(owner, raw, current));
    } else if (ctx.url === '/api/v1/helper-settings/admission') result = annexHelperSettings.admission(owner, current);
    else if (match[1]) result = annexHelperSettings.status(owner, decodeURIComponent(match[1]), current);
    else result = await annexHelperSettings.read(current);
    current();
    if (Buffer.byteLength(JSON.stringify(result)) > 256 * 1024) throw new HelperSettingsError('helper_settings_response_too_large');
    sendJson(ctx.res, 200, result);
  } catch (err) {
    const code = err instanceof HelperSettingsError ? err.code : 'helper_settings_unavailable';
    sendJson(ctx.res, code === 'helper_settings_authorization_revoked' ? 403 : code === 'helper_settings_outcome_unknown' ? 404 : code === 'helper_settings_intent_conflict' ? 409 : 400, { error: code });
  }
}

async function handleHostAvailabilityRoute(ctx: AnnexRouteContext, operation: AnnexOperationDefinition): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (operationControllerRefused(operation, ctx.requireMtls, () => ctx.req.resume())) return;
  const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const current = deriveOperationCurrent(operation,
    () => !!server && tlsServer === server && serverGeneration === generation && pairing.current()
      && !ctx.res.destroyed && !ctx.req.socket?.destroyed && reverseRequestLive(ctx.req),
    () => ctx.reauthorize().ok,
    () => new HostAvailabilityError('availability_authorization_changed'));
  const refuse = (error: unknown) => {
    if (ctx.res.destroyed || ctx.res.writableEnded) return;
    const code = error instanceof HostAvailabilityError ? error.code : 'availability_unconfirmed';
    sendJson(ctx.res, operationRefusalStatus(operation, code), { error: code });
  };
  try {
    current();
    const host = await import('./host-availability-host');
    current();
    if (!operation.request) { const view = host.hostAvailability.read(); current(); sendJson(ctx.res, operation.response.status, view); return; }
    readJsonBody(ctx, async body => {
      try {
        current();
        const peer = findPairedPeer(principal.fingerprint)!;
        const result = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () => host.changeHostAvailability(body, current));
        current();
        sendJson(ctx.res, operation.response.status, result);
      } catch (error) { refuse(error); }
    }, operationRequestMaxBytes(operation));
  } catch (error) { refuse(error); }
}

/** The person's selected-host controls, using the original effective pairing through the actual writer. */
async function handleRelationshipsRoute(ctx: AnnexRouteContext, operation: RelationshipRouteRequest['operation'], match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const owner = JSON.stringify([principal.fingerprint, principal.pin, principal.role, pairing.key, generation]);
  const current = () => {
    if (!server || tlsServer !== server || serverGeneration !== generation || !pairing.current()
      || !stillAuthorized(principal, authorizerDeps) || !reverseRequestLive(ctx.req)
      || ctx.req.aborted || ctx.req.socket?.destroyed || ctx.res.destroyed) throw new RelationshipError('relationship_authorization_revoked', 403);
  };
  try {
    current();
    const result = await dispatchRelationshipRoute(relationshipOperations, {
      operation, query: new URL(ctx.url, 'https://annex.invalid').searchParams,
      ...(operation === 'status' && { id: decodeURIComponent(match[1]) }),
      readBody: limit => readCappedBody(ctx.req, limit),
    }, () => ({ owner, current }));
    current();
    if (Buffer.byteLength(JSON.stringify(result.body)) > 2 * 1024 * 1024) throw new RelationshipError('relationship_response_too_large', 413);
    sendJson(ctx.res, result.status, result.body);
  } catch (error) {
    // telemetry-exempt: explicit bounded public refusal; retired pairing never receives private results.
    if (ctx.res.destroyed || ctx.res.writableEnded) return;
    const code = error instanceof RelationshipError ? error.code : 'invalid_relationship_request';
    sendJson(ctx.res, error instanceof RelationshipError ? error.status : 400, { error: code });
  }
}

async function handleHandoffPolicyRoute(ctx: AnnexRouteContext, kind: 'read' | 'submit' | 'status', match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const owner = JSON.stringify([principal.fingerprint, principal.pin, principal.role, pairing.key, generation]);
  const current = () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current()
      || !stillAuthorized(principal, authorizerDeps) || !reverseRequestLive(ctx.req)
      || ctx.req.aborted || ctx.req.socket?.destroyed || ctx.res.destroyed) throw new HandoffPolicyError('handoff_policy_authorization_changed', 403);
  };
  const result = await dispatchHandoffPolicyRoute(remoteHandoffPolicy, {
    kind, ...(kind === 'read' && { projectId: decodeURIComponent(match[1]) }),
    ...(kind === 'status' && { intent: { epoch: match[1], id: match[2] } }),
    readBody: limit => readCappedBody(ctx.req, limit),
  }, () => ({ owner, current }));
  try {
    current();
    if (Buffer.byteLength(JSON.stringify(result.body)) > 128 * 1024) throw new HandoffPolicyError('handoff_policy_response_too_large', 413);
    sendJson(ctx.res, result.status, result.body);
  } catch (error) {
    // telemetry-exempt: retired original authority withholds private results.
    if (!ctx.res.destroyed && !ctx.res.writableEnded) sendJson(ctx.res, error instanceof HandoffPolicyError ? error.status : 400, { error: error instanceof HandoffPolicyError ? error.code : 'invalid_handoff_policy' });
  }
}

async function handleStartupStatusRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  ctx.req.resume();
  if (ctx.requireMtls()) return;
  const server = tlsServer, generation = serverGeneration;
  const current = () => !!server && server === tlsServer && generation === serverGeneration
    && !ctx.req.aborted && !ctx.req.socket?.destroyed && !ctx.res.destroyed && reverseRequestLive(ctx.req) && ctx.reauthorize().ok;
  const encoded = JSON.stringify(readStartupStatus());
  if (!current()) { sendJson(ctx.res, 403, { error: 'startup_status_unauthorized' }); return; }
  ctx.res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encoded) });
  ctx.res.end(encoded);
}

async function handleIdentityRoute(ctx: AnnexRouteContext): Promise<void> {
  const identity = annexIdentity.getPublicIdentity();
  if (!identity) {
    sendJson(ctx.res, 503, { error: 'identity_not_ready' });
    return;
  }
  const settings = annexSettings.getSettings();
  sendJson(ctx.res, 200, {
    alias: settings.alias,
    icon: settings.icon,
    color: settings.color,
    fingerprint: identity.fingerprint,
    publicKey: identity.publicKey,
  });
}

/** Reverse publication keeps the original request/host authority, without retaining its buffered response body. */
function artifactRequestAuthority(req: http.IncomingMessage, reauthorize: AnnexRouteContext['reauthorize'], host: string): () => boolean {
  const server = tlsServer, generation = serverGeneration;
  return () => !!server && server === tlsServer && generation === serverGeneration && annexIdentity.getPublicIdentity()?.fingerprint === host
    && !req.aborted && !req.socket?.destroyed && reverseRequestLive(req) && reauthorize().ok;
}
function directArtifactAuthority(current: () => boolean, response: http.ServerResponse): () => boolean {
  return () => current() && !response.destroyed && !response.writableEnded;
}
async function handleDeletePatchArtifactRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  ctx.req.resume();
  if (ctx.requireMtls()) return;
  const principal = { ...ctx.principal }, pairing = humanPairings.capture(principal.fingerprint);
  const host = annexIdentity.getPublicIdentity()?.fingerprint ?? '';
  const requestCurrent = artifactRequestAuthority(ctx.req, ctx.reauthorize, host);
  const publication = ctx.assertRecoveryCurrent;
  try {
    const requester = captureDeletePatchArtifactRequester({ host, requester: principal.fingerprint, pairing,
      authorized: principal.via === 'reverse' ? requestCurrent : directArtifactAuthority(requestCurrent, ctx.res) });
    await respondDeletePatchArtifactRead(match[1], new URL(ctx.url, 'http://localhost').searchParams, requester, hostDeletePatchArtifacts(),
      (status, body, beforeBytes) => {
        const encoded = JSON.stringify(body);
        // Same source witness at direct publication and through F's final reverse rawSend. Never retain a body in the assertion.
        if (status === 200) {
          if (!beforeBytes) throw new Error('artifact_publication_assertion_required');
          ctx.assertRecoveryCurrent = combinePrivateReadAssertions(publication, beforeBytes);
          ctx.assertRecoveryCurrent();
        }
        ctx.res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encoded) }); ctx.res.end(encoded);
      });
  } catch {
    // telemetry-exempt: never disclose paths, retained owner keys, bytes or native errors after retirement.
    sendJson(ctx.res, 403, { version: 1, state: 'refused' });
  }
}

/** Independent of a completed preview response; prepared plans never retain the original request or its response body. */
function deletePatchOwnerAuthority(principal: AnnexPrincipal, pairing: ReturnType<HumanPairingLifetimes['capture']>, host: string): () => void {
  const server = tlsServer, generation = serverGeneration, epoch = mobileCommands.epoch;
  return () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.key || !pairing.current()
      || epoch !== mobileCommands.epoch || host !== annexIdentity.getPublicIdentity()?.fingerprint || !stillAuthorized(principal, authorizerDeps)) throw new DeletePatchReviewError('delete_patch_authorization_revoked');
  };
}
function deletePatchReadPublication(current: () => void, requestCurrent: () => boolean): () => void {
  return () => { current(); if (!requestCurrent()) throw new DeletePatchReviewError('delete_patch_authorization_revoked'); };
}
/** Host-built review/status only. Exact reviewed mutation dispatch remains separately gated. */
async function handleDeletePatchReadRoute(ctx: AnnexRouteContext, kind: 'review' | 'status', match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const principal = { ...ctx.principal }, epoch = mobileCommands.epoch;
  const pairing = humanPairings.capture(principal.fingerprint), host = annexIdentity.getPublicIdentity()?.fingerprint ?? '';
  const current = deletePatchOwnerAuthority(principal, pairing, host);
  const requestCurrent = artifactRequestAuthority(ctx.req, ctx.reauthorize, host);
  const beforeReply = deletePatchReadPublication(current, requestCurrent);
  try {
    beforeReply();
    if (kind === 'review' && (!deletePatchExecutorEnabled() || !annexControl.peerAgreedFeature(principal.fingerprint, DELETE_PATCH_EXECUTOR_FEATURE as Parameters<typeof annexControl.peerAgreedFeature>[1]))) {
      sendPrivateJson(ctx.res, 409, { error: 'delete_patch_executor_unavailable' }, beforeReply); return;
    }
    if (kind === 'status' && decodeURIComponent(match[1]) !== epoch) { sendPrivateJson(ctx.res, 409, { error: 'delete_patch_review_unknown_or_expired' }, beforeReply); return; }
    const result = await dispatchDeletePatchReadRoute(hostDeletePatchCommands(() => mobileCommands.epoch),
      { owner: { host, requester: principal.fingerprint, pairing: pairing.key! }, current },
      { kind, epoch, ...(kind === 'status' && { commandId: decodeURIComponent(match[2]) }), viewerFeatures: approvalFeatures(ctx.req.headers[APPROVAL_FEATURES_HEADER]), readBody: limit => readCappedBody(ctx.req, limit) });
    beforeReply(); ctx.assertRecoveryCurrent = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, beforeReply, result.assertCurrent);
    sendPrivateJson(ctx.res, result.status, result.body, ctx.assertRecoveryCurrent);
  } catch (error) {
    // telemetry-exempt: host paths, native diagnostics and original owner metadata never become an error response.
    if (ctx.res.destroyed || ctx.res.writableEnded) return;
    let code = error instanceof DeletePatchReviewError ? error.code : 'delete_patch_read_unavailable';
    try { beforeReply(); } catch { code = 'delete_patch_authorization_revoked'; }
    const status = code === 'delete_patch_authorization_revoked' ? 403 : code === 'invalid_delete_patch_request' ? 400 : code === 'delete_patch_review_unknown' ? 404 : isBodyTooLarge(error) ? 413 : 409;
    sendJson(ctx.res, status, { error: code });
  }
}

async function handleProjectFileOperationRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const pairing = () => {
    const peer = ctx.principal && (mobileSessionPeers.get(ctx.principal.fingerprint) ?? annexPeers.getPeer(ctx.principal.fingerprint));
    return JSON.stringify([peer?.pairingId, peer?.tlsCertificateFingerprint, peer?.role]);
  };
  const originalPairing = pairing();
  const lifetime = humanPairings.capture(ctx.principal!.fingerprint);
  const server = tlsServer, generation = serverGeneration;
  const authorized = () => {
    if (!server || tlsServer !== server || serverGeneration !== generation || !lifetime.current() || ctx.req.socket?.destroyed || ctx.principal?.via === 'reverse' && !reverseRequestLive(ctx.req) || pairing() !== originalPairing || !ctx.reauthorize().ok) throw new RemoteFileError('authorization_revoked');
  };
  const projectId = decodeURIComponent(match[1]);
  const project = await findProjectById(projectId);
  if (!project) { ctx.req.resume(); sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
  let body: unknown;
  try { body = JSON.parse((await readCappedBody(ctx.req, MAX_BODY_SIZE)).toString('utf8')); }
  catch (error) { if (isBodyTooLarge(error)) refuseOversizedBody(ctx.req, ctx.res); else sendJson(ctx.res, 400, { error: 'invalid_json' }); return; }
  if (ctx.requireMtls()) return;
  if (!body || typeof body !== 'object' || Array.isArray(body)) { sendJson(ctx.res, 400, { error: 'invalid_request' }); return; }
  const request = body as RemoteFileRequest;
  if (request.agentId !== undefined && typeof request.agentId !== 'string') { sendJson(ctx.res, 400, { error: 'invalid_target' }); return; }
  const root = await resolveShellCwd(project, request.agentId);
  if (!root || request.root !== undefined && request.root !== root) { sendJson(ctx.res, 409, { error: 'stale_target' }); return; }
  const current = Object.assign(async () => {
    authorized();
    const now = await findProjectById(projectId);
    if (!now || now.path !== project.path || await resolveShellCwd(now, request.agentId) !== root) throw new RemoteFileError('stale_target');
    // The lookups above can yield to disconnect/re-pair. This is the last synchronous fence before the service acts.
    authorized();
  }, { check: authorized });
  try { sendJson(ctx.res, 200, await projectFileOperation(root, request, current, JSON.stringify([ctx.principal?.fingerprint, originalPairing, projectId, request.agentId ?? null, root, lifetime.key]))); }
  catch (error) {
    const code = error instanceof RemoteFileError ? error.code : (error as NodeJS.ErrnoException).code;
    const safe = ['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR'].includes(code ?? '') ? code : error instanceof RemoteFileError ? code : 'file_operation_failed';
    sendJson(ctx.res, code === 'authorization_revoked' || code === 'path_denied' ? 403 : code === 'changed' || code === 'stale_target' ? 409 : code === 'ENOENT' ? 404 : 400, { error: safe });
  }
}

async function handleProjectFilesTreeRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const projectId = decodeURIComponent(match[1]);
  const project = await findProjectById(projectId);
  if (!project) {
    sendJson(ctx.res, 404, { error: 'project_not_found' });
    return;
  }
  const url = new URL(ctx.req.url || '/', 'http://localhost');
  const relPath = url.searchParams.get('path') || '.';
  const depth = parseInt(url.searchParams.get('depth') || '2', 10);
  const includeHidden = url.searchParams.get('includeHidden') === 'true';
  const resolvedProject = path.resolve(project.path);
  const fullPath = relPath === '.' ? resolvedProject : path.resolve(resolvedProject, relPath);
  if (fullPath !== resolvedProject && !fullPath.startsWith(resolvedProject + path.sep)) {
    sendJson(ctx.res, 403, { error: 'path_traversal' });
    return;
  }
  try {
    if (ctx.requireMtls()) return;
    await assertAllowedPath(fullPath);
    const tree = await fileService.readTree(fullPath, { depth: Math.min(20, Math.max(0, depth || 2)), includeHidden });
    if (ctx.requireMtls()) return;
    sendJson(ctx.res, 200, tree);
  } catch (err) {
    sendJson(ctx.res, 500, { error: err instanceof Error ? err.message : 'read_tree_failed' });
  }
}

async function handleProjectFilesReadRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const projectId = decodeURIComponent(match[1]);
  const project = await findProjectById(projectId);
  if (!project) {
    sendJson(ctx.res, 404, { error: 'project_not_found' });
    return;
  }
  const url = new URL(ctx.req.url || '/', 'http://localhost');
  const relPath = url.searchParams.get('path');
  if (!relPath) {
    sendJson(ctx.res, 400, { error: 'path_required' });
    return;
  }
  const resolvedProject = path.resolve(project.path);
  const fullPath = path.resolve(resolvedProject, relPath);
  if (fullPath !== resolvedProject && !fullPath.startsWith(resolvedProject + path.sep)) {
    sendJson(ctx.res, 403, { error: 'path_traversal' });
    return;
  }
  try {
    if (ctx.principal?.via === 'reverse' && (!reverseRequestLive(ctx.req) || ctx.requireMtls())) return;
    if (ctx.requireMtls()) return;
    await assertAllowedPath(fullPath);
    const content = await fileService.readFile(fullPath);
    if (ctx.requireMtls()) return;
    if (ctx.principal?.via === 'reverse' && (!reverseRequestLive(ctx.req) || ctx.requireMtls())) return;
    ctx.res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': Buffer.byteLength(content),
    });
    ctx.res.end(content);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      sendJson(ctx.res, 404, { error: 'file_not_found' });
    } else {
      sendJson(ctx.res, 500, { error: err instanceof Error ? err.message : 'read_failed' });
    }
  }
}

type CapturedPairing = ReturnType<typeof humanPairings.capture>;

function captureRoutePairing(ctx: AnnexRouteContext): CapturedPairing | null {
  return ctx.principal ? humanPairings.capture(ctx.principal.fingerprint) : null;
}

function refuseIfGitAuthChanged(
  ctx: AnnexRouteContext,
  pairing: CapturedPairing | null,
  send: (status: number, body: unknown) => void = (status, body) => sendJson(ctx.res, status, body),
): boolean {
  const authorization = ctx.reauthorize();
  if (isRefusal(authorization)) {
    send(authorization.status, { error: authorization.error });
    return true;
  }
  if (pairing && !pairing.current()) {
    send(403, { error: 'authorization_revoked' });
    return true;
  }
  return false;
}

async function selectedGitCwd(
  ctx: AnnexRouteContext,
  project: { path: string },
  pairing: CapturedPairing | null,
  body?: GitTargetSelection,
  refuse?: (status: number, body: unknown) => void,
  worktreeDeps?: WorktreeConfinementDeps,
): Promise<string | null> {
  const qs = new URL(ctx.req.url || '/', 'http://localhost').searchParams;
  const selection: GitTargetSelection = body ?? {
    agentId: qs.get('agentId') ?? undefined,
    expectedWorktreePath: qs.get('expectedWorktreePath') ?? undefined,
    worktreeId: qs.get('worktreeId') ?? undefined,
  };
  const send = refuse ?? ((status: number, replyBody: unknown) => sendJson(ctx.res, status, replyBody));
  try {
    const cwd = await resolveGitTarget(project.path, selection, async () => {
      const durable = await agentConfig.listDurable(project.path);
      const running = [...agentRegistry.getAllRegistrations()].filter(([, r]) => r.projectPath === project.path).map(([id, r]) => ({ id, worktreePath: r.cwd }));
      return [...durable, ...running.filter((r) => !durable.some((d) => d.id === r.id))];
    }, () => gitService.listWorktrees(project.path), worktreeDeps);
    if (refuseIfGitAuthChanged(ctx, pairing, send)) return null;
    return cwd;
  } catch (err) {
    if (refuseIfGitAuthChanged(ctx, pairing, send)) return null;
    if (err instanceof GitTargetError) {
      send(err.status, { error: err.message });
      return null;
    }
    appLog('core:annex', 'warn', 'Remote git target resolution failed', { meta: { fallback: 'git_target_failed', ...boundedErrorMeta(err) } });
    const failure = formatGitFailure(err, 'git_target_failed');
    send(failure.status, failure.body);
    return null;
  }
}

async function handleGitInfoRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const pairing = captureRoutePairing(ctx);
  const projectId = decodeURIComponent(match[1]);
  if (refuseDispatcherGit(ctx, projectId)) return;
  const project = await findProjectById(projectId);
  if (refuseIfGitAuthChanged(ctx, pairing)) return;
  if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
  const cwd = await selectedGitCwd(ctx, project, pairing);
  if (!cwd) return;
  try {
    sendGitRead(ctx, await gitRead.readInfo(cwd, project.path), pairing);
  } catch (err) {
    sendGitFailure(ctx, err, 'git_info_failed', pairing);
  }
}

async function handleGitLogRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const pairing = captureRoutePairing(ctx);
  const projectId = decodeURIComponent(match[1]);
  if (refuseDispatcherGit(ctx, projectId)) return;
  const project = await findProjectById(projectId);
  if (refuseIfGitAuthChanged(ctx, pairing)) return;
  if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
  const cwd = await selectedGitCwd(ctx, project, pairing);
  if (!cwd) return;
  const url = new URL(ctx.req.url || '/', 'http://localhost');
  const limit = parseInt(url.searchParams.get('limit') || '50', 10);
  const offset = parseInt(url.searchParams.get('offset') || '0', 10);
  try {
    sendGitRead(ctx, await gitRead.readLog(cwd, limit, offset, project.path), pairing);
  } catch (err) {
    sendGitFailure(ctx, err, 'git_log_failed', pairing);
  }
}

async function handleGitDiffRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const pairing = captureRoutePairing(ctx);
  const projectId = decodeURIComponent(match[1]);
  if (refuseDispatcherGit(ctx, projectId)) return;
  const project = await findProjectById(projectId);
  if (refuseIfGitAuthChanged(ctx, pairing)) return;
  if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
  const cwd = await selectedGitCwd(ctx, project, pairing);
  if (!cwd) return;
  const url = new URL(ctx.req.url || '/', 'http://localhost');
  const filePath = url.searchParams.get('file');
  if (!filePath) { sendJson(ctx.res, 400, { error: 'file_required' }); return; }
  const staged = url.searchParams.get('staged') === 'true';
  const base = url.searchParams.get('base');
  const rawScope = url.searchParams.get('pathScope');
  if (rawScope !== null && rawScope !== 'repo' && rawScope !== 'cwd') {
    sendGitRead(ctx, { status: 400, body: { error: 'invalid_path_scope' } }, pairing);
    return;
  }
  const pathScope: gitRead.PathScope = rawScope === 'repo' || rawScope === 'cwd' ? rawScope : (base !== null ? 'cwd' : 'repo');
  try {
    sendGitRead(ctx, base === null
      ? await gitRead.readDiff(cwd, filePath, staged, pathScope, project.path)
      : await gitRead.readDiffSinceCommit(cwd, filePath, staged, base, pathScope, project.path), pairing);
  } catch (err) {
    sendGitFailure(ctx, err, 'git_diff_failed', pairing);
  }
}

const MAX_GIT_ERROR_REPLY_CHARS = 256;

function redactGitErrorMessage(raw: string): string {
  const redactor = createDiagRedactor({ homeDir: os.homedir() });
  let out = redactor.text(raw)
    // Quoted or backtick-wrapped absolute / home-anchored paths (may contain spaces).
    .replace(/'(?:<home>|\/|[A-Za-z]:[\\/]|\\\\)[^'\r\n]*'/gi, "'<path>'")
    .replace(/"(?:<home>|\/|[A-Za-z]:[\\/]|\\\\)[^"\r\n]*"/gi, '"<path>"')
    .replace(/`(?:<home>|\/|[A-Za-z]:[\\/]|\\\\)[^`\r\n]*`/gi, '`<path>`')
    // Unquoted paths: once matched, redact through to the next double-quote/backtick or end of line
    // (apostrophes stay part of the path so /Users/o'brien/repo never leaks its tail).
    .replace(/<home>[^"`\r\n]*/gi, '<path>')
    .replace(/\bfile:\/\/[^"`\r\n]*/gi, '<path>')
    .replace(/[A-Za-z]:\\[^"`\r\n]*/g, '<path>')
    .replace(/(?<![\w.])[A-Za-z]:\/[^"`\r\n]*/g, '<path>')
    .replace(/\\\\[^"`\r\n]*/g, '<path>')
    .replace(/(?<!:\/)\/(?:Users|home|Volumes|private|var|tmp|etc|opt|mnt|srv|root|data|media|Library|Applications|System|usr)\/[^"`\r\n]*/g, '<path>')
    .replace(/(?<![\w.:/])\/{1,2}[^"`\r\n]+/g, '<path>')
    // Sweep any tail left after a single-quoted path containing an interior apostrophe (e.g. '/Users/o'brien/x').
    .replace(/'<path>'[^\s"`]*/g, "'<path>'")
    .replace(/\s+/g, ' ')
    .trim();
  if (out.length > MAX_GIT_ERROR_REPLY_CHARS) {
    out = `${out.slice(0, MAX_GIT_ERROR_REPLY_CHARS)}…`;
  }
  return out;
}

function formatGitFailure(err: unknown, fallback: string): gitRead.GitReadReply {
  const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
  const killed = err && typeof err === 'object' && 'killed' in err ? (err as { killed?: unknown }).killed === true : false;
  const msg = err instanceof Error ? err.message : '';

  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /stdout maxBuffer/i.test(msg)) {
    return { status: 413, body: { error: 'git_output_too_large' } };
  }
  if (code === 'ETIMEDOUT' || killed) {
    return { status: 504, body: { error: 'git_timeout' } };
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return { status: 403, body: { error: 'git_permission_denied' } };
  }
  if (/not a git repository/i.test(msg)) {
    return { status: 409, body: { error: 'not_git_repo' } };
  }
  if (/index\.lock|Unable to create .*\.lock/i.test(msg)) {
    return { status: 409, body: { error: 'git_repo_locked' } };
  }
  if (/unknown revision|bad revision|bad object|not a valid object name/i.test(msg)) {
    return { status: 404, body: { error: 'commit_not_found' } };
  }
  if (/ambiguous argument/i.test(msg)) {
    return { status: 400, body: { error: 'invalid_ref' } };
  }
  if (code === 'ENOENT') {
    return { status: 500, body: { error: 'git_not_available' } };
  }

  const redacted = msg ? redactGitErrorMessage(msg) : '';
  return { status: 500, body: { error: redacted || fallback } };
}

/** A failure is answered under the same check as a result: Git's message is no more public than its output. */
function sendGitFailure(ctx: AnnexRouteContext, err: unknown, fallback: string, pairing: CapturedPairing | null): void {
  appLog('core:annex', 'warn', 'Remote git read failed', { meta: { fallback, ...boundedErrorMeta(err) } });
  sendGitRead(ctx, formatGitFailure(err, fallback), pairing);
}

/** A read that took more git after the target check answers only a peer that is still allowed. */
function sendGitRead(ctx: AnnexRouteContext, reply: gitRead.GitReadReply, pairing: CapturedPairing | null): void {
  if (refuseIfGitAuthChanged(ctx, pairing)) return;
  sendJson(ctx.res, reply.status, reply.body);
}

const GIT_LIST_WORKTREES_QUERY_KEYS = new Set(['agentId', 'expectedWorktreePath', 'worktreeId']);

/**
 * List a registered host project's confined git worktrees for the remote selector (#4669).
 * Requires mTLS + `controlsThisMachine`, captures pairing before the first await,
 * enforces strict query keys, and redacts home paths & error details.
 */
async function handleGitListWorktreesRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  const pairing = captureRoutePairing(ctx);
  const peer = ctx.principal ? findPairedPeer(ctx.principal.fingerprint) : undefined;
  if (!peer || !annexPeers.controlsThisMachine(peer)) {
    sendJson(ctx.res, 403, { error: 'peer_role_not_allowed' });
    return;
  }
  const projectId = decodeURIComponent(match[1]);
  if (refuseDispatcherGit(ctx, projectId)) return;
  const qs = new URL(ctx.req.url || '/', 'http://localhost').searchParams;
  for (const key of qs.keys()) {
    if (!GIT_LIST_WORKTREES_QUERY_KEYS.has(key)) {
      sendJson(ctx.res, 400, { error: 'invalid_query' });
      return;
    }
  }
  await withSettingsSurface(controllerSurface(peer), ctx.principal.fingerprint, async () => {
    const project = await findProjectById(projectId);
    if (refuseIfGitAuthChanged(ctx, pairing)) return;
    if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
    const cwd = await selectedGitCwd(ctx, project, pairing);
    if (!cwd) return;
    try {
      const agents = await agentConfig.listDurable(project.path);
      if (refuseIfGitAuthChanged(ctx, pairing)) return;
      sendGitRead(ctx, await gitRead.readWorktrees(project.path, agents), pairing);
    } catch (err) {
      sendGitFailure(ctx, err, 'git_read_failed', pairing);
    }
  });
}

async function handleGitRunReadRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const pairing = captureRoutePairing(ctx);
  const projectId = decodeURIComponent(match[1]);
  if (refuseDispatcherGit(ctx, projectId)) return;
  const project = await findProjectById(projectId);
  if (refuseIfGitAuthChanged(ctx, pairing)) return;
  if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
  const cwd = await selectedGitCwd(ctx, project, pairing);
  if (!cwd) return;
  const qs = new URL(ctx.req.url || '/', 'http://localhost').searchParams;
  try {
    switch (match[2]) {
      case 'diff-numstat': sendGitRead(ctx, await gitRead.readNumstat(cwd, qs.get('base'), project.path), pairing); return;
      case 'head-sha': sendGitRead(ctx, await gitRead.readHeadSha(cwd, project.path), pairing); return;
      case 'github-repo': sendGitRead(ctx, await gitRead.readGithubRepo(cwd), pairing); return;
    }
  } catch (err) { sendGitFailure(ctx, err, 'git_read_failed', pairing); }
}

async function handleGitShowCommitRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const pairing = captureRoutePairing(ctx);
  const projectId = decodeURIComponent(match[1]);
  if (refuseDispatcherGit(ctx, projectId)) return;
  const project = await findProjectById(projectId);
  if (refuseIfGitAuthChanged(ctx, pairing)) return;
  if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
  const cwd = await selectedGitCwd(ctx, project, pairing);
  if (!cwd) return;
  const url = new URL(ctx.req.url || '/', 'http://localhost');
  const hash = url.searchParams.get('hash');
  if (!hash) { sendJson(ctx.res, 400, { error: 'hash_required' }); return; }
  try {
    sendGitRead(ctx, await gitRead.readShowCommit(cwd, hash, project.path), pairing);
  } catch (err) {
    sendGitFailure(ctx, err, 'git_show_commit_failed', pairing);
  }
}

async function handleGitCommitDiffRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const pairing = captureRoutePairing(ctx);
  const projectId = decodeURIComponent(match[1]);
  if (refuseDispatcherGit(ctx, projectId)) return;
  const project = await findProjectById(projectId);
  if (refuseIfGitAuthChanged(ctx, pairing)) return;
  if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
  const cwd = await selectedGitCwd(ctx, project, pairing);
  if (!cwd) return;
  const url = new URL(ctx.req.url || '/', 'http://localhost');
  const hash = url.searchParams.get('hash');
  const filePath = url.searchParams.get('file');
  if (!hash || !filePath) { sendJson(ctx.res, 400, { error: 'hash_and_file_required' }); return; }
  try {
    sendGitRead(ctx, await gitRead.readCommitDiff(cwd, hash, filePath, project.path), pairing);
  } catch (err) {
    sendGitFailure(ctx, err, 'git_commit_diff_failed', pairing);
  }
}

/** Captured before discovery/body I/O; session-only pairings use the same effective authorizer. */
function operationOwner(ctx: AnnexRouteContext): string | undefined {
  const auth = ctx.reauthorize();
  return isRefusal(auth) ? undefined : JSON.stringify([ctx.principal.fingerprint, ctx.principal.pin, annexPeers.trustOf(auth.peer), auth.peer.kind]);
}

async function handleOperationCapabilitiesRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  sendJson(ctx.res, 200, operationReceipts.capabilities());
}

async function handleOperationReceiptRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  const query = new URL(ctx.url, 'https://localhost').searchParams;
  if (['epoch', 'intentId', 'intentHash'].some(key => query.getAll(key).length !== 1)) {
    sendJson(ctx.res, 400, { error: 'invalid_operation_receipt' }); return;
  }
  // Retained authorization scope survives successful deletion. No agent lookup or action occurs here.
  const reply = operationReceipts.lookup(operationOwner(ctx), query.get('epoch'), query.get('intentId'), query.get('intentHash'));
  sendJson(ctx.res, reply.status, reply.body);
}

/** Receipt work outlives a healthy 202, while cancellation, revocation and its own deadline still fence effects. */
function operationLifetime(ctx: AnnexRouteContext, owner: string | undefined) {
  const principal = { ...ctx.principal }, generation = serverGeneration, server = tlsServer, epoch = operationReceipts.epoch;
  const expiresAt = Date.now() + 5 * 60_000;
  let cancelled = false, handedOff = false, pendingResponse = false, settled = false, projectRegistrationCurrent = true;
  const sameOwner = () => {
    const auth = reauthorize(principal, authorizerDeps);
    return !!owner && !isRefusal(auth)
      && JSON.stringify([principal.fingerprint, principal.pin, annexPeers.trustOf(auth.peer), auth.peer.kind]) === owner;
  };
  const onAbort = () => { cancelled = true; };
  const onClose = () => { if (!ctx.res.writableFinished) cancelled = true; };
  const onFinish = () => { if (pendingResponse && ctx.res.writableFinished) handedOff = true; };
  const offProjects = projectStore.onProjectsChanged(() => { projectRegistrationCurrent = false; });
  ctx.req.once('aborted', onAbort);
  ctx.res.on('close', onClose);
  ctx.res.on('finish', onFinish);
  return {
    get settled() { return settled; },
    sameOwner,
    current: () => !settled && !cancelled && Date.now() < expiresAt && projectRegistrationCurrent
      && tlsServer === server && serverGeneration === generation && operationReceipts.epoch === epoch && sameOwner()
      && (handedOff
        // Direct HTTP normally closes after its response. Reverse still owns its original live link.
        ? principal.via !== 'reverse' || reverseRequestLive(ctx.req)
        : !ctx.res.destroyed && reverseRequestLive(ctx.req) && !isRefusal(ctx.reauthorize())),
    prepareHandoff: () => { pendingResponse = true; },
    settle: () => {
      settled = true;
      offProjects();
      ctx.req.removeListener('aborted', onAbort);
      ctx.res.removeListener('close', onClose);
      ctx.res.removeListener('finish', onFinish);
    },
  };
}

function sendOperationRefusal(ctx: AnnexRouteContext, body: Record<string, unknown>, owner: string | undefined, status: number, result: unknown): void {
  const claim = body[OPERATION_RECEIPT_FIELD] as { version?: unknown; epoch?: unknown; intentId?: unknown } | undefined;
  if (claim?.version === 1 && typeof claim.epoch === 'string' && typeof claim.intentId === 'string'
    && claim.epoch.length <= 64 && claim.intentId.length <= 64 && owner && operationOwner(ctx) === owner) {
    ctx.res.setHeader(OPERATION_REFUSAL_HEADER, JSON.stringify({ version: 1, epoch: claim.epoch, intentId: claim.intentId,
      intentHash: operationIntentHash(ctx.url.split('?')[0], body), notDispatched: true }));
  }
  sendJson(ctx.res, status, result);
}

async function replyToOperation(ctx: AnnexRouteContext, body: Record<string, unknown>, owner: string | undefined,
  run: (current?: () => boolean) => Promise<OperationReply>, onSettled?: () => void): Promise<void> {
  const claimed = body[OPERATION_RECEIPT_FIELD] !== undefined;
  const lifetime = claimed ? operationLifetime(ctx, owner) : undefined;
  const current = () => lifetime ? lifetime.current() : !!owner && operationOwner(ctx) === owner && reverseRequestLive(ctx.req);
  let started = false;
  const guarded = async () => {
    started = true;
    try { return current() ? await run(lifetime?.current) : { status: 403, body: { error: 'authorization_revoked' }, notDispatched: true }; }
    finally { lifetime?.settle(); onSettled?.(); }
  };
  const reply: OperationReply = !claimed ? await guarded()
    : owner ? await operationReceipts.execute(owner, body[OPERATION_RECEIPT_FIELD], operationIntentHash(ctx.url.split('?')[0], body), guarded, work => ctx.trackOperation?.(work))
      : { status: 403, body: { error: 'authorization_revoked' } };
  if (!started) { lifetime?.settle(); onSettled?.(); }
  if (ctx.res.destroyed || ctx.res.writableEnded) return;
  if (claimed && !lifetime?.sameOwner()) {
    const committed = reply.status === 409 && !!(reply.body && typeof reply.body === 'object' && (reply.body as { committed?: unknown }).committed === true);
    if (committed) { sendJson(ctx.res, 409, reply.body); return; }
    sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return;
  }
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (reply.notDispatched) { sendOperationRefusal(ctx, body, owner, reply.status, reply.body); return; }
  if (reply.status === 202 && started && !lifetime?.settled) lifetime?.prepareHandoff();
  sendJson(ctx.res, reply.status, reply.body);
}

async function handleGitReviewRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const pairing = captureRoutePairing(ctx);
  const projectId = decodeURIComponent(match[1]);
  if (refuseDispatcherGit(ctx, projectId)) return;
  const project = await findProjectById(projectId);
  if (refuseIfGitAuthChanged(ctx, pairing)) return;
  if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
  const cwd = await selectedGitCwd(ctx, project, pairing);
  if (!cwd) return;
  const qs = new URL(ctx.req.url || '/', 'http://localhost').searchParams;
  const base = qs.get('base') || undefined;
  try {
    switch (match[2]) {
      case 'branch-changes':
        sendGitRead(ctx, await gitRead.readBranchChanges(cwd, base, qs.get('counts') === 'true', project.path), pairing);
        return;
      case 'branch-log':
        sendGitRead(ctx, await gitRead.readBranchLog(cwd, base, project.path), pairing);
        return;
      case 'branch-file-patch': {
        const file = qs.get('file');
        if (!file) { sendJson(ctx.res, 400, { error: 'file_required' }); return; }
        sendGitRead(ctx, await gitRead.readBranchFilePatch(cwd, file, base, project.path), pairing);
        return;
      }
      case 'pull-request-info':
        sendGitRead(ctx, await gitRead.readPullRequestInfo(cwd, project.path), pairing);
        return;
    }
  } catch (err) {
    sendGitFailure(ctx, err, 'git_read_failed', pairing);
  }
}

async function handleGitOperationRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const pairing = humanPairings.capture(ctx.principal.fingerprint);
  const owner = operationOwner(ctx);
  const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
  const initialPeer = findPairedPeer(principal.fingerprint);
  if (!initialPeer || !annexPeers.controlsThisMachine(initialPeer)) {
    sendJson(ctx.res, 403, { error: 'peer_role_not_allowed' });
    return;
  }
  const trust = () => { const peer = findPairedPeer(principal.fingerprint); return peer && JSON.stringify([annexPeers.trustOf(peer), peer.kind]); };
  const originalTrust = trust();
  const originalConfigGeneration = agentConfig.agentConfigGeneration();
  let registrationsCurrent = true;
  let receiptActive = false;
  let receiptCurrent: (() => boolean) | undefined;
  const authority = () => !!originalTrust && pairing.current() && registrationsCurrent && tlsServer === server && serverGeneration === generation && (receiptCurrent ? receiptCurrent() : reverseRequestLive(ctx.req)
    && !ctx.res.destroyed && !isRefusal(ctx.reauthorize())) && trust() === originalTrust;
  const projectId = decodeURIComponent(match[1]);
  if (refuseDispatcherGit(ctx, projectId)) return;
  const operation = match[2];
  const project = await findProjectById(projectId);
  if (refuseIfGitAuthChanged(ctx, pairing)) return;
  if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
  const offProjects = projectStore.onProjectsChanged(() => { registrationsCurrent = false; });
  const releaseOnResponse = () => { if (!receiptActive) offProjects(); };
  ctx.res.once('close', releaseOnResponse);
  ctx.res.once('finish', releaseOnResponse);
  const writeWorktreeDeps: WorktreeConfinementDeps = { carryPrefix: true, requireExistingPrefix: true };
  readJsonBody(ctx, async (body) => {
    receiptActive = body[OPERATION_RECEIPT_FIELD] !== undefined;
    const cwd = await selectedGitCwd(ctx, project, pairing, body, (status, result) => sendOperationRefusal(ctx, body, owner, status, result), writeWorktreeDeps);
    if (!cwd) { offProjects(); return; }
    await withSettingsSurface(controllerSurface(initialPeer), principal.fingerprint, () =>
      replyToOperation(ctx, body, owner, async (current) => {
        receiptCurrent = current;
        try {
          const registration = typeof body.agentId === 'string' ? agentRegistry.get(body.agentId) : undefined;
          const selectionCurrent = () => authority() && agentConfig.agentConfigGeneration() === originalConfigGeneration
            && (typeof body.agentId !== 'string' || agentRegistry.get(body.agentId) === registration);
          const beforeEffect = gitEffectFence({ projectPath: project.path, cwd }, selectionCurrent, async () => {
            const currentProject = await findProjectById(projectId);
            if (!currentProject || currentProject.path !== project.path) return null;
            const currentCwd = await resolveGitTarget(currentProject.path, body,
              async () => {
                const durable = await agentConfig.listDurable(currentProject.path);
                const running = [...agentRegistry.getAllRegistrations()].filter(([, r]) => r.projectPath === currentProject.path).map(([id, r]) => ({ id, worktreePath: r.cwd }));
                return [...durable, ...running.filter((r) => !durable.some((d) => d.id === r.id))];
              }, () => gitService.listWorktrees(currentProject.path), writeWorktreeDeps);
            const finalProject = await findProjectById(projectId);
            return finalProject?.path === project.path ? { projectPath: finalProject.path, cwd: currentCwd } : null;
          });
          await beforeEffect();
          let result;
          switch (operation) {
            case 'discard': result = await gitService.discardFile(cwd, body.path as string, body.isUntracked === true); break;
            case 'push-branch': result = await gitService.pushUpstream(cwd, beforeEffect); break;
            case 'open-pull-request': result = await gitService.openPullRequest(cwd, body.url as string, (url) => shell.openExternal(url), beforeEffect); break;
            case 'stage': result = await gitService.stage(cwd, body.path as string); break;
            case 'unstage': result = await gitService.unstage(cwd, body.path as string); break;
            case 'stage-all': result = await gitService.stageAll(cwd); break;
            case 'unstage-all': result = await gitService.unstageAll(cwd); break;
            case 'commit': result = await gitService.commit(cwd, body.message as string); break;
            case 'push': result = await gitService.push(cwd, beforeEffect); break;
            case 'pull': result = await gitService.pull(cwd, beforeEffect); break;
            case 'checkout': result = await gitService.checkout(cwd, body.branch as string); break;
            case 'stash': result = await gitService.stash(cwd); break;
            case 'stash-pop': result = await gitService.stashPop(cwd); break;
            default: return { status: 400, body: { error: 'unknown_operation' } };
          }
          if (!authority()) {
            return { status: 409, body: { error: 'authorization_revoked', committed: true } };
          }
          return { status: 200, body: result };
        } catch (err) {
          return { status: 500, body: { error: err instanceof Error ? err.message : 'git_operation_failed' } };
        }
      }, offProjects));
  });
}

function sessionRequestAuthority(ctx: AnnexRouteContext, startAgentId?: string): () => void {
  const version = projectStore.projectRegistryMutationState();
  return () => {
    if (!stillAuthorized(ctx.principal, authorizerDeps) || ctx.principal?.via === 'reverse' && !reverseRequestLive(ctx.req)) throw new AgentSessionResumeError('authorization_revoked', 'Control access changed. Reconnect before trying again.', 403);
    if (startAgentId) assertDispatcherCommand('agent.start', startAgentId);
    const now = projectStore.projectRegistryMutationState();
    if (now.pending || now.generation !== version.generation) throw new AgentSessionResumeError('stale_state', 'The project changed. Refresh before trying again.');
  };
}
function sessionRequestFailure(ctx: AnnexRouteContext, error: unknown): void {
  if (isBodyTooLarge(error)) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: { code: 'too_large', message: 'The session request is too large.' } }); return; }
  if (error instanceof MobileControlError) { sendJson(ctx.res, error.statusCode, { error: { code: error.code, message: error.detail || error.message } }); return; }
  if (error instanceof AgentSessionResumeError) { sendJson(ctx.res, error.status, { error: { code: error.code, message: error.message } }); return; }
  if (error instanceof SyntaxError || error instanceof URIError) { sendJson(ctx.res, 400, { error: { code: 'invalid_session', message: 'Invalid session request.' } }); return; }
  sendJson(ctx.res, 409, { error: { code: 'session_request_failed', message: 'The session request failed. Check the agent before trying again.' } });
}
async function handleSessionListRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  ctx.res.setHeader('Cache-Control', 'no-store');
  try {
    const agentId = decodeURIComponent(match[1]);
    const query = new URL(ctx.req.url || '/', 'http://localhost').searchParams;
    const projectId = query.get('projectId');
    if (!projectId) throw new AgentSessionResumeError('projectId_required', 'A project is required.', 400);
    const current = sessionRequestAuthority(ctx);
    current();
    const target = await findMobileAgent(agentId);
    current();
    if (!target || target.project.id !== projectId) throw new AgentSessionResumeError('agent_not_found', 'This agent is not available in the selected project.', 404);
    const rows = await listAgentResumeSessions(target.project, agentId, current, query.get('orchestrator') || undefined);
    current();
    sendJson(ctx.res, 200, rows);
  } catch (error) { sessionRequestFailure(ctx, error); }
}
async function handleSessionResumeRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  ctx.res.setHeader('Cache-Control', 'no-store');
  try {
    const agentId = decodeURIComponent(match[1]);
    const sessionId = decodeURIComponent(match[2]);
    if (!agentId || agentId.length > 240 || !validSelectedSessionId(sessionId)) throw new AgentSessionResumeError('invalid_session', 'Choose a session from this agent’s history.', 400);
    const raw: unknown = JSON.parse((await readCappedBody(ctx.req, 128 * 1024)).toString('utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((key) => key !== 'message')
      || 'message' in raw && raw.message !== undefined && typeof raw.message !== 'string') throw new AgentSessionResumeError('invalid_message', 'The session request accepts only an optional task message.', 400);
    const current = sessionRequestAuthority(ctx, agentId);
    current();
    const target = await findMobileAgent(agentId);
    current();
    if (!target) throw new AgentSessionResumeError('agent_not_found', 'This durable agent is no longer available.', 404);
    const result = await resumeSelectedAgentSession(target.project, agentId, sessionId, (raw as { message?: string }).message, current);
    current();
    broadcastSnapshotRefresh();
    sendJson(ctx.res, 200, result);
  } catch (error) { sessionRequestFailure(ctx, error); }
}

async function handleSessionTranscriptRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const agentId = decodeURIComponent(match[1]);
  const sessionId = decodeURIComponent(match[2]);
  if (await refusedAsDispatcherHelper(ctx.res, agentId, { sessionId }, ctx)) return;
  if (refuseIfTerminalReadRevoked(ctx)) return;
  const url = new URL(ctx.req.url || '/', 'http://localhost');
  const projectId = url.searchParams.get('projectId');
  const orchestrator = url.searchParams.get('orchestrator') || undefined;
  const offset = parseInt(url.searchParams.get('offset') || '0', 10);
  const limit = parseInt(url.searchParams.get('limit') || '100', 10);
  if (!projectId) { sendJson(ctx.res, 400, { error: 'projectId_required' }); return; }
  let project: Project | undefined;
  try {
    project = dispatcherFolderProject(projectId) ?? await findProjectById(projectId);
    if (refuseIfTerminalReadRevoked(ctx)) return;
    if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
    const config = await agentConfig.getDurableConfig(project.path, agentId);
    if (refuseIfTerminalReadRevoked(ctx)) return;
    const provider = await resolveOrchestrator(project.path, orchestrator || config?.orchestrator);
    if (refuseIfTerminalReadRevoked(ctx)) return;
    if (!isSessionCapable(provider)) { sendJson(ctx.res, 200, null); return; }
    const cwd = config?.worktreePath || project.path;
    const rawEvents = await provider.readSessionTranscript(sessionId, cwd);
    if (refuseIfTerminalReadRevoked(ctx)) return;
    if (!rawEvents) { sendJson(ctx.res, 200, null); return; }
    const events = normalizeSessionEvents(rawEvents);
    sendJson(ctx.res, 200, paginateEvents(events, offset, limit));
  } catch (err) {
    if (refuseIfTerminalReadRevoked(ctx)) return;
    if (!project) throw err;
    sendJson(ctx.res, 500, { error: err instanceof Error ? err.message : 'read_transcript_failed' });
  }
}

async function handleSessionSummaryRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const agentId = decodeURIComponent(match[1]);
  const sessionId = decodeURIComponent(match[2]);
  if (await refusedAsDispatcherHelper(ctx.res, agentId, { sessionId }, ctx)) return;
  if (refuseIfTerminalReadRevoked(ctx)) return;
  const url = new URL(ctx.req.url || '/', 'http://localhost');
  const projectId = url.searchParams.get('projectId');
  const orchestrator = url.searchParams.get('orchestrator') || undefined;
  if (!projectId) { sendJson(ctx.res, 400, { error: 'projectId_required' }); return; }
  let project: Project | undefined;
  try {
    project = dispatcherFolderProject(projectId) ?? await findProjectById(projectId);
    if (refuseIfTerminalReadRevoked(ctx)) return;
    if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
    const config = await agentConfig.getDurableConfig(project.path, agentId);
    if (refuseIfTerminalReadRevoked(ctx)) return;
    const provider = await resolveOrchestrator(project.path, orchestrator || config?.orchestrator);
    if (refuseIfTerminalReadRevoked(ctx)) return;
    if (!isSessionCapable(provider)) { sendJson(ctx.res, 200, null); return; }
    const cwd = config?.worktreePath || project.path;
    const rawEvents = await provider.readSessionTranscript(sessionId, cwd, { maxBytes: SUMMARY_TRANSCRIPT_MAX_BYTES });
    if (refuseIfTerminalReadRevoked(ctx)) return;
    if (!rawEvents) { sendJson(ctx.res, 200, null); return; }
    const events = normalizeSessionEvents(rawEvents);
    sendJson(ctx.res, 200, buildSessionSummary(events, provider.id));
  } catch (err) {
    if (refuseIfTerminalReadRevoked(ctx)) return;
    if (!project) throw err;
    sendJson(ctx.res, 500, { error: err instanceof Error ? err.message : 'get_summary_failed' });
  }
}

function incompleteInstallationPrompt(request: permissionQueue.PendingPermission): boolean {
  return !!boundToolInput(request.toolInput).toolInputTruncated
    || Buffer.byteLength(request.toolName) > 1024 || Buffer.byteLength(request.message ?? '') > 4096;
}

/** Bind a live prompt to this server run, registered durable, runtime and original paired viewers. */
function captureInstallationPermission(origin: permissionQueue.InstallationPermissionOrigin) {
  const { agentId, sessionId } = origin;
  const server = wss, generation = serverGeneration, epoch = mobileCommands.epoch;
  const runtime = getAgentRuntime(agentId), registration = agentRegistry.get(agentId);
  if (!server || !tlsServer || runtime?.kind !== 'chat' || !origin.isRuntime(runtime)
    || registration?.runtime !== 'chat' || !registration.nonce) return;
  const { projectPath, nonce } = registration;
  const projects = projectStore.projectRegistryMutationState();
  const durable = agentConfig.peekCachedDurableConfig(projectPath, agentId);
  if (projects.pending || !durable || durable.id !== agentId || durable.controllerHelper || isDisposedAgent(durable)) return;
  const identity = heldAgentIdentityKey(durable);
  const currentAgent = () => {
    const now = projectStore.projectRegistryMutationState();
    const agent = agentConfig.peekCachedDurableConfig(projectPath, agentId);
    return !!tlsServer && wss === server && generation === serverGeneration && epoch === mobileCommands.epoch
      && !now.pending && now.generation === projects.generation && agent?.id === agentId && !isDisposedAgent(agent)
      && !agent.controllerHelper && !isDisabledDispatcherId(agentId) && !activeDispatcher(agentId) && !mobileDispatcherHelpers.isKnownHelperId(agentId)
      && heldAgentIdentityKey(agent) === identity && agentRegistry.get(agentId) === registration
      && registration.nonce === nonce && registration.projectPath === projectPath && registration.runtime === 'chat'
      && getAgentRuntime(agentId) === runtime && runtime.agentId === agentId && runtime.isRunning()
      && !['sleeping', 'error'].includes(runtime.getState()) && runtime.getSessionId?.() === sessionId && origin.current();
  };
  if (!currentAgent()) return;
  const viewers = new Map<WebSocket, { fingerprint: string; current: () => boolean }>();
  for (const ws of server.clients) {
    const fingerprint = wsPeerFingerprints.get(ws), incarnation = wsPeerIncarnations.get(ws);
    if (!fingerprint || !incarnation) continue;
    const pairing = humanPairings.capture(fingerprint), connection = statusConnections.get(ws);
    const current = () => server.clients.has(ws) && ws.readyState === WebSocket.OPEN && statusConnections.get(ws) === connection
      && wsPeerFingerprints.get(ws) === fingerprint && wsPeerIncarnations.get(ws) === incarnation
      && pairing.current() && controlStillAllowed(ws) && currentAgent();
    if (current()) viewers.set(ws, { fingerprint, current });
  }
  return {
    readable: (fingerprint: string) => [...viewers.values()].some(viewer => viewer.fingerprint === fingerprint && viewer.current()),
    deliver(request: permissionQueue.PendingPermission, current: () => boolean) {
      const audience = new Map<WebSocket, () => boolean>();
      for (const [ws, viewer] of viewers) audience.set(ws, () => viewer.current() && current());
      if (![...audience.values()].some(check => check())) return;
      const incomplete = incompleteInstallationPrompt(request);
      const payload = {
        requestId: request.requestId, agentId,
        toolName: Buffer.byteLength(request.toolName) <= 1024 ? request.toolName : 'Tool',
        ...boundToolInput(request.toolInput),
        message: incomplete ? 'This approval cannot be completed on this viewer.' : request.message,
        timeout: request.timeoutMs, deadline: request.createdAt + request.timeoutMs,
        remainingMs: Math.max(0, request.createdAt + request.timeoutMs - Date.now()),
      };
      broadcastFrame('permission:request', JSON.stringify({ type: 'permission:request', payload }), undefined, undefined, audience);
    },
  };
}

/** Whole queued request, fetched over the same authenticated pinned route as its answer. */
async function handleFullQueuedPermissionRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const principal = ctx.mobilePrincipal;
  if (!principal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
  let agentId: string, requestId: string;
  try { agentId = decodeURIComponent(match[1]); requestId = decodeURIComponent(match[2]); }
  catch { sendJson(ctx.res, 400, { error: 'invalid_path' }); return; } // telemetry-exempt: malformed path has no request content to log.
  const scoped = permissionQueue.installationPrompt(agentId, requestId, principal);
  const pairing = scoped && captureRoutePairing(ctx);
  if (await refusedAsDispatcherHelper(ctx.res, agentId, {}, ctx)) return;
  if (refuseIfTerminalReadRevoked(ctx)) return;
  if (scoped !== undefined) {
    const current = () => ctx.principal?.via === 'direct' && principal === ctx.principal.fingerprint
      && !!pairing?.current() && !isRefusal(ctx.reauthorize()) && stillAuthorized(ctx.principal, authorizerDeps)
      && scoped?.current() === true;
    if (!scoped || !current()) { sendJson(ctx.res, 404, { error: 'request_not_found' }); return; }
    try {
      const body = JSON.stringify({ version: 1, request: scoped.request });
      const bytes = Buffer.byteLength(body);
      if (!current()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      if (bytes > FULL_EVENT_MAX_BYTES) { sendJson(ctx.res, 413, { error: 'event_too_large' }); return; }
      ctx.res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      ctx.res.end(current() ? body : undefined);
    } catch {
      // telemetry-exempt: private responses never log transport or serialization errors.
      if (!ctx.res.headersSent) sendJson(ctx.res, 404, { error: 'request_not_found' });
      else ctx.res.destroy();
    }
    return;
  }
  const request = permissionQueue.listPending().find(item => item.requestId === requestId && item.agentId === agentId);
  if (!request) { sendJson(ctx.res, 404, { error: 'request_not_found' }); return; }
  const event = queuedPermissionReview(request);
  const body = JSON.stringify({ version: 1, request, digest: fullEventDigest(event) });
  const bytes = Buffer.byteLength(body);
  if (bytes > FULL_EVENT_MAX_BYTES) { sendJson(ctx.res, 413, { error: 'event_too_large', bytes, maximumBytes: FULL_EVENT_MAX_BYTES }); return; }
  if (!stillAuthorized(ctx.principal, authorizerDeps)) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
  rememberReviewed(principal, mobileCommands.epoch, event);
  ctx.res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': bytes, 'Cache-Control': 'no-store' });
  ctx.res.end(body);
}

async function handlePermissionResponseRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const agentId = decodeURIComponent(match[1]);
  readJsonBody(ctx, (body) => handlePermissionResponse(ctx, agentId, body));
}

async function handleDurableCreationRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const projectId = decodeURIComponent(match[1]);
  const project = await findProjectById(projectId);
  if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
  readJsonBody(ctx, async (body) => {
    const name = body.name as string;
    const color = body.color as string;
    if (!name || !color) {
      sendJson(ctx.res, 400, { error: 'name and color are required' });
      return;
    }
    // The name becomes a folder and a git branch on this machine (#2221).
    const nameProblem = body.useWorktree !== false ? validateAgentGitName(name, 'folder') : null;
    if (nameProblem) {
      sendJson(ctx.res, 400, { error: 'invalid_name', message: nameProblem });
      return;
    }
    try {
      const config = await agentConfig.createDurable(
        project.path,
        name,
        color,
        body.model as string | undefined,
        body.useWorktree !== false,
        body.orchestrator as string | undefined,
        typeof body.freeAgentMode === 'boolean' ? body.freeAgentMode : undefined,
        body.mcpIds as string[] | undefined,
      );
      broadcastSnapshotRefresh();
      // Another computer's create never copies this project's legacy agent defaults (#3245); say when it has some.
      const legacy = await legacyDefaultsNotCopied(project.path);
      sendJson(ctx.res, 201, legacy ? { ...config, legacyDefaults: legacy } : config);
    } catch (err) {
      sendJson(ctx.res, 500, { error: err instanceof Error ? err.message : 'create_failed' });
    }
  });
}

async function handleDurableDeleteRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const owner = operationOwner(ctx), generation = serverGeneration, originalServer = tlsServer;
  const projectId = decodeURIComponent(match[1]);
  const agentId = decodeURIComponent(match[2]);
  const project = await findProjectById(projectId);
  if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
  readJsonBody(ctx, async (body) => {
    // No default: a request that names no mode must not delete anything (#4504).
    const mode = body.mode;
    if (!isAgentDeleteMode(mode)) { sendOperationRefusal(ctx, body, owner, 400, { error: 'invalid_mode' }); return; }
    // A patch is written to a file chosen on this machine, which a remote can't do.
    if (mode === 'save-patch') { sendOperationRefusal(ctx, body, owner, 400, { error: 'save_patch_needs_file' }); return; }
    const helpers = body.helpers;
    if (helpers !== undefined && helpers !== 'dispose' && helpers !== 'keep') { sendOperationRefusal(ctx, body, owner, 400, { error: 'invalid_helpers' }); return; }
    const choice = helpers as HelperDeleteChoice | undefined;
    await replyToOperation(ctx, body, owner, async (current) => {
      const latest = await findProjectById(projectId);
      if (latest?.path !== project.path || serverGeneration !== generation || tlsServer !== originalServer
        || (current ? !current() : ctx.res.destroyed || operationOwner(ctx) !== owner || !reverseRequestLive(ctx.req))) {
        return { status: 409, body: { error: 'operation_target_changed' }, notDispatched: true };
      }
      try {
        // The same service as the local delete (#3199): an orchestrator's helpers
        // are settled first, and it refuses the same way (a choice to make, the Dispatcher).
        const result = await deleteAgent(project.path, agentId, { mode, helpers: choice });
        // Disposed helpers leave every window even when the agent itself stayed.
        if (result.ok || (result.helpers?.helperIds?.length ?? 0) > 0) broadcastSnapshotRefresh();
        return { status: 200, body: result };
      } catch (err) {
        return { status: 500, body: { error: err instanceof Error ? err.message : 'delete_failed' } };
      }
    });
  });
}

/**
 * Full read and partial write of a durable agent's saved record (#4667),
 * reusing agentConfig.getDurableConfig, withSavedAccess and
 * agentConfig.updateDurableConfig with secret redaction on read and partial
 * merges that never drop unset or legacy fields.
 */
function parseDurableConfigIds(match: RegExpMatchArray): { projectId: string; agentId: string } {
  let projectId: string;
  let agentId: string;
  try {
    projectId = decodeURIComponent(match[1]);
    agentId = decodeURIComponent(match[2]);
  } catch {
    throw new DurableConfigRouteError('invalid_id', 400);
  }
  if (!isSafeRemoteConfigId(projectId) || !isSafeRemoteConfigId(agentId)) {
    throw new DurableConfigRouteError('invalid_id', 400);
  }
  return { projectId, agentId };
}

function parseDurableConfigQuery(url: string): { forLaunch: boolean } {
  const query = new URL(url, 'http://localhost').searchParams;
  for (const key of query.keys()) {
    if (key !== 'forLaunch') throw new DurableConfigRouteError('invalid_query', 400);
  }
  const values = query.getAll('forLaunch');
  if (values.length === 0) return { forLaunch: false };
  if (values.length > 1) throw new DurableConfigRouteError('invalid_query', 400);
  const raw = values[0];
  if (raw === '1' || raw === 'true') return { forLaunch: true };
  if (raw === '0' || raw === 'false') return { forLaunch: false };
  throw new DurableConfigRouteError('invalid_query', 400);
}

const durableConfigHostDeps = {
  getDurableConfig: (projectPath: string, agentId: string, options?: { forLaunch: boolean }) =>
    agentConfig.getDurableConfig(projectPath, agentId, ...(options ? [options] : [])),
  updateDurableConfig: (
    projectPath: string,
    agentId: string,
    updates: Parameters<typeof agentConfig.updateDurableConfig>[2],
    precondition?: Parameters<typeof agentConfig.updateDurableConfig>[4],
  ) => agentConfig.updateDurableConfig(projectPath, agentId, updates, undefined, precondition),
  withSavedAccess: <T extends Parameters<typeof withSavedAccess>[0]>(agent: T) => withSavedAccess(agent),
};

const agentConfigParityHostDeps = {
  getDurableConfig: (projectPath: string, agentId: string) => agentConfig.getDurableConfig(projectPath, agentId),
  resolveOrchestrator: (projectPath: string, orchestrator?: string) => resolveOrchestrator(projectPath, orchestrator),
  withAgentTransition: <T>(agentId: string, fn: () => Promise<T>) => withAgentTransition(agentId, fn),
  readMcpConfig: (worktreePath: string, conv?: agentSettingsService.SettingsConventions) =>
    agentSettingsService.readMcpConfig(worktreePath, conv),
  deleteSkill: (worktreePath: string, skillName: string, conv?: agentSettingsService.SettingsConventions) =>
    agentSettingsService.deleteSkill(worktreePath, skillName, conv),
  getProjectConfigBreakdown: (...args: Parameters<typeof getProjectConfigBreakdown>) =>
    getProjectConfigBreakdown(...args),
  removePluginInjectionItem: (...args: Parameters<typeof removePluginInjectionItem>) =>
    removePluginInjectionItem(...args),
};

const pluginAgentConfigHostDeps = {
  getPluginManifest: async (pluginId: string) => {
    await pluginManifestRegistry.initializeTrustedManifests();
    return pluginManifestRegistry.getManifest(pluginId);
  },
  updateProjectAgentDefaults: (...args: Parameters<typeof agentSettingsService.updateProjectAgentDefaults>) =>
    agentSettingsService.updateProjectAgentDefaults(...args),
  setPluginManagedParts: async (projectPath: string, pluginId: string, update: import('./plugin-parts').PluginManagedPartsUpdate) => {
    const { setPluginManagedParts } = await import('./plugin-parts');
    return setPluginManagedParts(projectPath, pluginId, update);
  },
  readPluginManagedParts: async (projectPath: string, pluginId: string) => {
    const { readPluginManagedParts } = await import('./plugin-parts');
    return readPluginManagedParts(projectPath, pluginId);
  },
  writeSourceSkillContent: (...args: Parameters<typeof agentSettingsService.writeSourceSkillContent>) =>
    agentSettingsService.writeSourceSkillContent(...args),
  deleteSourceSkill: (...args: Parameters<typeof agentSettingsService.deleteSourceSkill>) =>
    agentSettingsService.deleteSourceSkill(...args),
  writeSourceAgentTemplateContent: (...args: Parameters<typeof agentSettingsService.writeSourceAgentTemplateContent>) =>
    agentSettingsService.writeSourceAgentTemplateContent(...args),
  deleteSourceAgentTemplate: (...args: Parameters<typeof agentSettingsService.deleteSourceAgentTemplate>) =>
    agentSettingsService.deleteSourceAgentTemplate(...args),
};

const handleDurableConfigGetRoute = Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (!ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
  const epoch = mobileCommands.epoch, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(ctx.principal.fingerprint);
  const authorized = () => mobileCommands.epoch === epoch && pairing.current() && stillAuthorized(ctx.principal, authorizerDeps)
    && ctx.reauthorize().ok && tlsServer === server && serverGeneration === generation
    && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
  const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => { if (!authorized()) throw new Error('durable_config_authorization_revoked'); });
  ctx.assertRecoveryCurrent = current;
  try {
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    const { projectId, agentId } = parseDurableConfigIds(match);
    const { forLaunch } = parseDurableConfigQuery(ctx.url);
    const project = projectId === DISPATCHER_PROJECT_ID
      ? activeDispatcher(agentId)?.project
      : await findProjectById(projectId);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
    const payload = await readDurableConfigForRemote(durableConfigHostDeps, { id: project.id, path: project.path }, agentId, forLaunch);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    sendPrivateJson(ctx.res, 200, payload, current);
  } catch (err) {
    // telemetry-exempt: saved agent config values and paths must never enter telemetry.
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (err instanceof DurableConfigRouteError) { sendJson(ctx.res, err.statusCode, { error: err.code }); return; }
    appLog('core:annex', 'warn', 'Remote durable config read failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'durable_config_read_failed' });
  }
}, { privateRead: true as const });

async function handleDurableConfigPatchRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (!ctx.mobilePrincipal) { sendJsonAndDrain(ctx.req, ctx.res, 403, { error: 'client_certificate_required' }); return; }
  const epoch = mobileCommands.epoch, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(ctx.principal.fingerprint);
  const authorized = () => mobileCommands.epoch === epoch && pairing.current() && stillAuthorized(ctx.principal, authorizerDeps)
    && ctx.reauthorize().ok && tlsServer === server && serverGeneration === generation
    && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
  try {
    if (!authorized()) { sendJsonAndDrain(ctx.req, ctx.res, 403, { error: 'authorization_revoked' }); return; }
    const { projectId, agentId } = parseDurableConfigIds(match);
    let rawBody: unknown;
    try {
      rawBody = JSON.parse((await readCappedBody(ctx.req, DURABLE_CONFIG_LIMITS.maxBodyBytes)).toString('utf8'));
    } catch (error) {
      if (isBodyTooLarge(error)) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'durable_config_too_large' }); return; }
      sendJson(ctx.res, 400, { error: 'invalid_update' });
      return;
    }
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    const project = projectId === DISPATCHER_PROJECT_ID
      ? activeDispatcher(agentId)?.project
      : await findProjectById(projectId);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
    const payload = await updateDurableConfigForRemote(durableConfigHostDeps, { id: project.id, path: project.path }, agentId, rawBody);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (project.id !== DISPATCHER_PROJECT_ID) {
      broadcastToAllWindows(IPC.WINDOW.REQUEST_DURABLE_RELOAD, project.id);
    }
    broadcastSnapshotRefresh();
    sendJson(ctx.res, 200, payload);
  } catch (err) {
    // telemetry-exempt: saved agent config values and paths must never enter telemetry.
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (err instanceof DurableConfigRouteError) { sendJson(ctx.res, err.statusCode, { error: err.code }); return; }
    appLog('core:annex', 'warn', 'Remote durable config update failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'durable_config_update_failed' });
  }
}

/**
 * Parsed MCP server list for an agent (#4667), reusing agentSettings.readMcpConfig
 * with secret redaction on env vars, flags and embedded tokens.
 */
const handleAgentMcpServersRoute = Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (!ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
  const epoch = mobileCommands.epoch, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(ctx.principal.fingerprint);
  const authorized = () => mobileCommands.epoch === epoch && pairing.current() && stillAuthorized(ctx.principal, authorizerDeps)
    && ctx.reauthorize().ok && tlsServer === server && serverGeneration === generation
    && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
  const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => { if (!authorized()) throw new Error('mcp_servers_authorization_revoked'); });
  ctx.assertRecoveryCurrent = current;
  try {
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    const { projectId, agentId } = parseDurableConfigIds(match);
    const project = await findProjectById(projectId);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
    const payload = await readMcpServersForRemote(agentConfigParityHostDeps, { id: project.id, path: project.path }, agentId);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    sendPrivateJson(ctx.res, 200, payload, current);
  } catch (err) {
    // telemetry-exempt: MCP definitions and paths must never enter telemetry.
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (err instanceof DurableConfigRouteError) { sendJson(ctx.res, err.statusCode, { error: err.code }); return; }
    if (err instanceof AgentConfigParityError) { sendJson(ctx.res, err.statusCode, { error: err.code }); return; }
    appLog('core:annex', 'warn', 'Remote MCP server list read failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'mcp_servers_read_failed' });
  }
}, { privateRead: true as const });

/** Delete a provider skill directory for an agent (#4667), reusing withAgentTransition and agentSettings.deleteSkill. */
async function handleDeleteSkillRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (!ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
  const epoch = mobileCommands.epoch, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(ctx.principal.fingerprint);
  const authorized = () => mobileCommands.epoch === epoch && pairing.current() && stillAuthorized(ctx.principal, authorizerDeps)
    && ctx.reauthorize().ok && tlsServer === server && serverGeneration === generation
    && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
  try {
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    const { projectId, agentId } = parseDurableConfigIds(match);
    let skillName: string;
    try { skillName = decodeURIComponent(match[3]); } catch { sendJson(ctx.res, 400, { error: 'invalid_skill_name' }); return; }
    const project = await findProjectById(projectId);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
    const payload = await deleteSkillForRemote(agentConfigParityHostDeps, { id: project.id, path: project.path }, agentId, skillName);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    sendJson(ctx.res, 200, payload);
  } catch (err) {
    // telemetry-exempt: skill paths and names must never enter telemetry.
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (err instanceof DurableConfigRouteError) { sendJson(ctx.res, err.statusCode, { error: err.code }); return; }
    if (err instanceof AgentConfigParityError) { sendJson(ctx.res, err.statusCode, { error: err.code }); return; }
    appLog('core:annex', 'warn', 'Remote skill delete failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'skill_delete_failed' });
  }
}

/** Project config provenance breakdown (#4667), reusing getProjectConfigBreakdown with secret redaction. */
const handleProjectConfigBreakdownRoute = Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (!ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
  const epoch = mobileCommands.epoch, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(ctx.principal.fingerprint);
  const authorized = () => mobileCommands.epoch === epoch && pairing.current() && stillAuthorized(ctx.principal, authorizerDeps)
    && ctx.reauthorize().ok && tlsServer === server && serverGeneration === generation
    && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
  const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => { if (!authorized()) throw new Error('config_breakdown_authorization_revoked'); });
  ctx.assertRecoveryCurrent = current;
  try {
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    let projectId: string;
    try { projectId = decodeURIComponent(match[1]); } catch { sendJson(ctx.res, 400, { error: 'invalid_id' }); return; }
    if (!isSafeRemoteConfigId(projectId)) { sendJson(ctx.res, 400, { error: 'invalid_id' }); return; }
    const query = new URL(ctx.url, 'http://localhost').searchParams;
    for (const key of query.keys()) {
      if (key !== 'knownPluginId') { sendJson(ctx.res, 400, { error: 'invalid_query' }); return; }
    }
    const knownPluginIds = query.getAll('knownPluginId');
    const project = await findProjectById(projectId);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
    const payload = await readProjectConfigBreakdownForRemote(agentConfigParityHostDeps, { id: project.id, path: project.path }, knownPluginIds);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    sendPrivateJson(ctx.res, 200, payload, current);
  } catch (err) {
    // telemetry-exempt: project config contents must never enter telemetry.
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (err instanceof AgentConfigParityError) { sendJson(ctx.res, err.statusCode, { error: err.code }); return; }
    appLog('core:annex', 'warn', 'Remote project config breakdown read failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'config_breakdown_read_failed' });
  }
}, { privateRead: true as const });

/** Remove a plugin-injected project config item (#4667), reusing removePluginInjectionItem. */
async function handleRemovePluginInjectionItemRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (!ctx.mobilePrincipal) { sendJsonAndDrain(ctx.req, ctx.res, 403, { error: 'client_certificate_required' }); return; }
  const epoch = mobileCommands.epoch, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(ctx.principal.fingerprint);
  const authorized = () => mobileCommands.epoch === epoch && pairing.current() && stillAuthorized(ctx.principal, authorizerDeps)
    && ctx.reauthorize().ok && tlsServer === server && serverGeneration === generation
    && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
  try {
    if (!authorized()) { sendJsonAndDrain(ctx.req, ctx.res, 403, { error: 'authorization_revoked' }); return; }
    let projectId: string;
    try { projectId = decodeURIComponent(match[1]); } catch { sendJsonAndDrain(ctx.req, ctx.res, 400, { error: 'invalid_id' }); return; }
    if (!isSafeRemoteConfigId(projectId)) { sendJsonAndDrain(ctx.req, ctx.res, 400, { error: 'invalid_id' }); return; }
    let rawBody: unknown;
    try {
      rawBody = JSON.parse((await readCappedBody(ctx.req, AGENT_CONFIG_PARITY_LIMITS.maxBodyBytes)).toString('utf8'));
    } catch (error) {
      if (isBodyTooLarge(error)) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'invalid_body' }); return; }
      sendJsonAndDrain(ctx.req, ctx.res, 400, { error: 'invalid_body' });
      return;
    }
    if (
      !rawBody
      || typeof rawBody !== 'object'
      || Array.isArray(rawBody)
      || Object.keys(rawBody).some((k) => k !== 'itemId' && k !== 'expectedValue')
    ) {
      sendJsonAndDrain(ctx.req, ctx.res, 400, { error: 'invalid_body' });
      return;
    }
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    const project = await findProjectById(projectId);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
    const payload = await removePluginInjectionItemForRemote(
      agentConfigParityHostDeps,
      { id: project.id, path: project.path },
      (rawBody as { itemId?: unknown }).itemId,
      (rawBody as { expectedValue?: unknown }).expectedValue,
    );
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    sendJson(ctx.res, 200, payload);
  } catch (err) {
    // telemetry-exempt: item ids and paths must never enter telemetry.
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (err instanceof AgentConfigParityError) { sendJson(ctx.res, err.statusCode, { error: err.code }); return; }
    appLog('core:annex', 'warn', 'Remote plugin injection item removal failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'remove_plugin_injection_failed' });
  }
}

/**
 * Plugin agentConfig API host routes (#4667 PR 3):
 * - PATCH  /api/v1/projects/:id/plugins/:pluginId/agent-defaults
 * - POST   /api/v1/projects/:id/plugins/:pluginId/managed-parts
 * - GET    /api/v1/projects/:id/plugins/:pluginId/managed-parts
 * - POST   /api/v1/projects/:id/source-skills/:skillName
 * - DELETE /api/v1/projects/:id/source-skills/:skillName
 * - POST   /api/v1/projects/:id/source-agent-templates/:agentName
 * - DELETE /api/v1/projects/:id/source-agent-templates/:agentName
 */
function parseProjectAndSegment(match: RegExpMatchArray, badSegmentCode: string): { projectId: string; segment: string } {
  let projectId: string;
  let segment: string;
  try {
    projectId = decodeURIComponent(match[1]);
    segment = decodeURIComponent(match[2]);
  } catch {
    throw new PluginAgentConfigError(badSegmentCode, 400);
  }
  if (!isSafeRemoteConfigId(projectId)) throw new PluginAgentConfigError('invalid_id', 400);
  return { projectId, segment };
}

const handlePluginManagedPartsReadRoute = Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (!ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
  const epoch = mobileCommands.epoch, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(ctx.principal.fingerprint);
  const authorized = () => mobileCommands.epoch === epoch && pairing.current() && stillAuthorized(ctx.principal, authorizerDeps)
    && ctx.reauthorize().ok && tlsServer === server && serverGeneration === generation
    && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
  const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => { if (!authorized()) throw new Error('plugin_managed_parts_authorization_revoked'); });
  ctx.assertRecoveryCurrent = current;
  try {
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    const { projectId, segment: pluginId } = parseProjectAndSegment(match, 'invalid_plugin_id');
    const project = await findProjectById(projectId);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
    const payload = await readPluginManagedPartsForRemote(pluginAgentConfigHostDeps, { id: project.id, path: project.path }, pluginId);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    sendPrivateJson(ctx.res, 200, payload, current);
  } catch (err) {
    // telemetry-exempt: plugin part content must never enter telemetry.
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (err instanceof PluginAgentConfigError) { sendJson(ctx.res, err.statusCode, { error: err.code }); return; }
    appLog('core:annex', 'warn', 'Remote plugin managed parts read failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'plugin_managed_parts_read_failed' });
  }
}, { privateRead: true as const });

function createPluginAgentConfigMutationRoute(
  kind: 'plugin-defaults' | 'plugin-managed-parts' | 'write-source-skill' | 'delete-source-skill' | 'write-source-template' | 'delete-source-template',
) {
  const hasBody = kind !== 'delete-source-skill' && kind !== 'delete-source-template';
  const badSegmentCode = kind === 'plugin-defaults' || kind === 'plugin-managed-parts'
    ? 'invalid_plugin_id'
    : kind === 'write-source-skill' || kind === 'delete-source-skill'
      ? 'invalid_skill_name'
      : 'invalid_template_name';

  return async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    const reply = (status: number, body: unknown) => {
      if (hasBody) sendJsonAndDrain(ctx.req, ctx.res, status, body);
      else sendJson(ctx.res, status, body);
    };
    if (!ctx.mobilePrincipal) { reply(403, { error: 'client_certificate_required' }); return; }
    const epoch = mobileCommands.epoch, server = tlsServer, generation = serverGeneration;
    const pairing = humanPairings.capture(ctx.principal.fingerprint);
    const authorized = () => mobileCommands.epoch === epoch && pairing.current() && stillAuthorized(ctx.principal, authorizerDeps)
      && ctx.reauthorize().ok && tlsServer === server && serverGeneration === generation
      && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    try {
      if (!authorized()) { reply(403, { error: 'authorization_revoked' }); return; }
      const { projectId, segment } = parseProjectAndSegment(match, badSegmentCode);
      let rawBody: unknown;
      if (hasBody) {
        try {
          rawBody = JSON.parse((await readCappedBody(ctx.req, PLUGIN_AGENT_CONFIG_LIMITS.maxBodyBytes)).toString('utf8'));
        } catch (error) {
          if (isBodyTooLarge(error)) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'plugin_agent_config_too_large' }); return; }
          sendJson(ctx.res, 400, { error: 'invalid_plugin_agent_config' });
          return;
        }
      }
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      const project = await findProjectById(projectId);
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }

      let payload: unknown;
      if (kind === 'plugin-defaults') {
        payload = await updatePluginAgentDefaultsForRemote(pluginAgentConfigHostDeps, { id: project.id, path: project.path }, segment, rawBody);
      } else if (kind === 'plugin-managed-parts') {
        payload = await setPluginManagedPartsForRemote(pluginAgentConfigHostDeps, { id: project.id, path: project.path }, segment, rawBody);
      } else if (kind === 'write-source-skill') {
        if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody) || Object.keys(rawBody).some((k) => k !== 'content')) {
          throw new PluginAgentConfigError('invalid_content', 400);
        }
        payload = await writeSourceSkillForRemote(pluginAgentConfigHostDeps, { id: project.id, path: project.path }, segment, (rawBody as { content?: unknown }).content);
      } else if (kind === 'delete-source-skill') {
        payload = await deleteSourceSkillForRemote(pluginAgentConfigHostDeps, { id: project.id, path: project.path }, segment);
      } else if (kind === 'write-source-template') {
        if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody) || Object.keys(rawBody).some((k) => k !== 'content')) {
          throw new PluginAgentConfigError('invalid_content', 400);
        }
        payload = await writeSourceAgentTemplateForRemote(pluginAgentConfigHostDeps, { id: project.id, path: project.path }, segment, (rawBody as { content?: unknown }).content);
      } else {
        payload = await deleteSourceAgentTemplateForRemote(pluginAgentConfigHostDeps, { id: project.id, path: project.path }, segment);
      }
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendJson(ctx.res, 200, payload);
    } catch (err) {
      // telemetry-exempt: plugin config content and paths must never enter telemetry.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      if (err instanceof PluginAgentConfigError) { sendJson(ctx.res, err.statusCode, { error: err.code }); return; }
      appLog('core:annex', 'warn', 'Remote plugin agentConfig operation failed', { meta: { kind, ...boundedErrorMeta(err) } });
      sendJson(ctx.res, 500, { error: 'plugin_agent_config_failed' });
    }
  };
}

const handlePluginAgentDefaultsPatchRoute = createPluginAgentConfigMutationRoute('plugin-defaults');
const handlePluginManagedPartsSetRoute = createPluginAgentConfigMutationRoute('plugin-managed-parts');
const handleWriteSourceSkillRoute = createPluginAgentConfigMutationRoute('write-source-skill');
const handleDeleteSourceSkillRoute = createPluginAgentConfigMutationRoute('delete-source-skill');
const handleWriteSourceAgentTemplateRoute = createPluginAgentConfigMutationRoute('write-source-template');
const handleDeleteSourceAgentTemplateRoute = createPluginAgentConfigMutationRoute('delete-source-template');

async function handleWorktreeStatusRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const projectId = decodeURIComponent(match[1]);
  const agentId = decodeURIComponent(match[2]);
  const project = await findProjectById(projectId);
  if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
  try {
    const status = await agentConfig.getWorktreeStatus(project.path, agentId);
    sendJson(ctx.res, 200, status);
  } catch (err) {
    sendJson(ctx.res, 500, { error: err instanceof Error ? err.message : 'status_failed' });
  }
}

function agentParityReadRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, authorized: () => boolean) => Promise<AgentParityReply>,
  errorCode: string,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) return;
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => !!server && server === tlsServer && generation === serverGeneration && pairing.current()
      && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
      && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('agent_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    try {
      const reply = await run(ctx, match, authorized);
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw agent paths, grants or settings content.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex agent parity read failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

const annexAgentParity = createDefaultAnnexAgentParityHost(() => broadcastSnapshotRefresh());

let annexProjectParityHost: ReturnType<typeof createDefaultAnnexProjectParityHost> | null = null;
function getAnnexProjectParity() {
  return (annexProjectParityHost ??= createDefaultAnnexProjectParityHost(() => broadcastSnapshotRefresh()));
}

function projectParityReadRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, authorized: () => boolean) => Promise<AppParityReply>,
  errorCode: string,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) return;
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJson(ctx.res, 403, { error: 'peer_role_not_allowed' });
      return;
    }
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('project_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    try {
      const reply = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () =>
        run(ctx, match, authorized),
      );
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw host paths or project settings content.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex project parity read failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

function projectParityWriteRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, body: unknown, authorized: () => boolean) => Promise<AppParityReply>,
  errorCode: string,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { ctx.req.resume(); return; }
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJsonAndDrain(ctx.req, ctx.res, 403, { error: 'peer_role_not_allowed' });
      return;
    }
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('project_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    let body: unknown = {};
    try {
      const raw = (await readCappedBody(ctx.req, PROJECT_PARITY_WRITE_MAX_BYTES)).toString('utf8').trim();
      if (raw.length > 0) body = JSON.parse(raw);
    } catch (err) {
      // telemetry-exempt: never log raw write payload.
      if (isBodyTooLarge(err)) {
        sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'payload_too_large' });
        return;
      }
      sendJson(ctx.res, 400, { error: 'invalid_body' });
      return;
    }
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    let committed = false;
    try {
      const reply = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () =>
        run(ctx, match, body, authorized),
      );
      committed = reply.committed === true;
      if (reply.status === 409 && (reply.body as { committed?: unknown } | null)?.committed === true) {
        sendJson(ctx.res, 409, reply.body);
        return;
      }
      if (!authorized()) {
        if (committed) {
          sendJson(ctx.res, 409, { error: 'authorization_revoked_after_commit', committed: true });
          return;
        }
        sendJson(ctx.res, 403, { error: 'authorization_revoked' });
        return;
      }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw host paths or project settings content.
      if (!authorized()) {
        if (committed) {
          sendJson(ctx.res, 409, { error: 'authorization_revoked_after_commit', committed: true });
          return;
        }
        sendJson(ctx.res, 403, { error: 'authorization_revoked' });
        return;
      }
      appLog('core:annex', 'warn', 'Annex project parity write failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

const handleProjectRepoKeysRoute = projectParityReadRoute(
  (_ctx, _match, authorized) => getAnnexProjectParity().readRepoKeys(authorized),
  'project_repo_keys_failed',
);
const handleProjectCheckGitRoute = projectParityReadRoute(
  (_ctx, match, authorized) => getAnnexProjectParity().checkGit(match[1], authorized),
  'project_check_git_failed',
);
const handleProjectGitInitRoute = projectParityWriteRoute(
  (_ctx, match, body, authorized) => getAnnexProjectParity().gitInit(match[1], body, authorized),
  'project_git_init_failed',
);
const handleProjectReorderRoute = projectParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexProjectParity().reorderProjects(body, authorized),
  'project_reorder_failed',
);
const handleProjectClubhouseFilesRoute = projectParityReadRoute(
  (_ctx, match, authorized) => getAnnexProjectParity().listClubhouseFiles(match[1], authorized),
  'project_clubhouse_files_failed',
);
const handleProjectStateApplyRoute = projectParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexProjectParity().applyProjectState(body, authorized),
  'project_state_apply_failed',
);
const handleProjectWriteLaunchWrapperRoute = projectParityWriteRoute(
  (_ctx, match, body, authorized) => getAnnexProjectParity().writeLaunchWrapper(match[1], body, authorized),
  'project_write_launch_wrapper_failed',
);
const handleProjectWriteMcpCatalogRoute = projectParityWriteRoute(
  (_ctx, match, body, authorized) => getAnnexProjectParity().writeMcpCatalog(match[1], body, authorized),
  'project_write_mcp_catalog_failed',
);
const handleProjectWriteDefaultMcpsRoute = projectParityWriteRoute(
  (_ctx, match, body, authorized) => getAnnexProjectParity().writeDefaultMcps(match[1], body, authorized),
  'project_write_default_mcps_failed',
);
const handleProjectLinksApplyRoute = projectParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexProjectParity().applyProjectLinks(body, authorized),
  'project_links_apply_failed',
);
const handleProjectResetRoute = projectParityWriteRoute(
  (_ctx, match, body, authorized) => getAnnexProjectParity().resetProject(match[1], body, authorized),
  'project_reset_failed',
);
const handleProjectImportRetireReviewRoute = projectParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexProjectParity().reviewImportRetirement(body, authorized),
  'project_import_retire_review_failed',
);
const handleProjectImportRetireRoute = projectParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexProjectParity().retireImport(body, authorized),
  'project_import_retire_failed',
);

const handleAgentHelpersRoute = agentParityReadRoute(
  (ctx, match, authorized) => annexAgentParity.readHelpers(match[1], match[2], new URL(ctx.url, 'http://localhost').searchParams, authorized),
  'list_helpers_failed',
);
const handleAgentDisposeChecksRoute = agentParityReadRoute(
  (_ctx, match, authorized) => annexAgentParity.readDisposeChecks(match[1], match[2], authorized),
  'dispose_checks_failed',
);
const handleAgentDeleteHelpersPreviewRoute = agentParityReadRoute(
  (ctx, match, authorized) => annexAgentParity.readDeleteHelpersPreview(match[1], match[2], new URL(ctx.url, 'http://localhost').searchParams, authorized),
  'delete_helpers_preview_failed',
);
const handleAgentHelperAccessRoute = agentParityReadRoute(
  (ctx, match, authorized) => annexAgentParity.readHelperAccess(match[1], match[2], new URL(ctx.url, 'http://localhost').searchParams, authorized),
  'helper_access_failed',
);
const handleAgentGrantsReadRoute = agentParityReadRoute(
  (_ctx, match, authorized) => annexAgentParity.readAgentGrants(match[1], match[2], authorized),
  'grants_read_failed',
);
const handleGrantToolsRoute = agentParityReadRoute(
  (_ctx, _match, authorized) => annexAgentParity.readGrantTools(authorized),
  'grant_tools_failed',
);
const handleProjectAgentBackupRoute = agentParityReadRoute(
  (_ctx, match, authorized) => annexAgentParity.readBackupInfo(match[1], authorized),
  'backup_info_failed',
);

const AGENT_PARITY_WRITE_MAX_BYTES = 256 * 1024;

function agentParityWriteRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, body: unknown, authorized: () => boolean) => Promise<AgentParityReply>,
  errorCode: string,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { ctx.req.resume(); return; }
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('agent_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    let body: unknown = {};
    try {
      const raw = (await readCappedBody(ctx.req, AGENT_PARITY_WRITE_MAX_BYTES)).toString('utf8').trim();
      if (raw.length > 0) body = JSON.parse(raw);
    } catch (err) {
      // telemetry-exempt: never log raw write payload.
      if (isBodyTooLarge(err)) {
        sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'payload_too_large' });
        return;
      }
      sendJson(ctx.res, 400, { error: 'invalid_body' });
      return;
    }
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJson(ctx.res, 403, { error: 'authorization_revoked' });
      return;
    }
    try {
      const reply = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () =>
        run(ctx, match, body, authorized),
      );
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw agent paths, grants or settings content.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex agent parity write failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

const handleAgentRemoveDisposedRoute = agentParityWriteRoute(
  (_ctx, match, body, authorized) => annexAgentParity.removeDisposed(match[1], match[2], body, authorized),
  'remove_disposed_failed',
);
const handleAgentRemoveDisposedManyRoute = agentParityWriteRoute(
  (_ctx, _match, body, authorized) => annexAgentParity.removeDisposedMany(body, authorized),
  'remove_disposed_many_failed',
);
const handleAgentTurnOffOrchestrationRoute = agentParityWriteRoute(
  (_ctx, match, body, authorized) => annexAgentParity.turnOffOrchestration(match[1], match[2], body, authorized),
  'turn_off_orchestration_failed',
);
const handleAgentSessionNameRoute = agentParityWriteRoute(
  (_ctx, match, body, authorized) => annexAgentParity.updateSessionName(match[1], match[2], body, authorized),
  'update_session_name_failed',
);
const handleAgentSetGrantRoute = agentParityWriteRoute(
  (_ctx, match, body, authorized) => annexAgentParity.setAgentGrant(match[1], match[2], body, authorized),
  'set_grant_failed',
);
const handleAgentResetGrantsRoute = agentParityWriteRoute(
  (_ctx, match, body, authorized) => annexAgentParity.resetAgentGrants(match[1], match[2], body, authorized),
  'reset_grants_failed',
);
const handleAgentUndoGrantChangeRoute = agentParityWriteRoute(
  (_ctx, match, body, authorized) => annexAgentParity.undoAgentGrantChange(match[1], match[2], body, authorized),
  'undo_grant_change_failed',
);
const handleProjectAgentBackupRestoreRoute = agentParityWriteRoute(
  (_ctx, match, body, authorized) => annexAgentParity.restoreFromBackup(match[1], body, authorized),
  'restore_backup_failed',
);

let annexAgentReadsParityHost: ReturnType<typeof createDefaultAnnexAgentReadsParityHost> | null = null;
function getAnnexAgentReadsParity() {
  return (annexAgentReadsParityHost ??= createDefaultAnnexAgentReadsParityHost());
}

/**
 * Paired-controller credential-free agent parity reads (#4013): pinned mTLS,
 * `controlsThisMachine`, `withSettingsSurface`, strict empty query, live
 * authorization checks, home/env/token redaction and UTF-8 response caps.
 */
function agentReadsParityRoute(
  run: (match: RegExpMatchArray, authorized: () => boolean) => Promise<AgentReadsParityReply>,
  errorCode: string,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) return;
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration, epoch = mobileCommands.epoch;
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJson(ctx.res, 403, { error: 'peer_role_not_allowed' });
      return;
    }
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration
        && mobileCommands.epoch === epoch && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('agent_reads_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    const query = new URL(ctx.url, 'http://localhost').searchParams;
    if ([...query.keys()].length > 0) {
      sendJson(ctx.res, 400, { error: 'invalid_query' });
      return;
    }
    try {
      const reply = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () =>
        run(match, authorized),
      );
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch {
      // telemetry-exempt: never log raw host paths, env values or CLI configuration content.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex agent parity read failed', { meta: { errorCode } });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

const handleAgentCliConfigScopesRoute = agentReadsParityRoute(
  (match, authorized) => getAnnexAgentReadsParity().readCliConfigScopes(match[1], match[2], authorized),
  'cli_config_scopes_failed',
);

const APP_PARITY_WRITE_MAX_BYTES = 128 * 1024;

function appParityReadRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, authorized: () => boolean) => Promise<AppParityReply>,
  errorCode: string,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) return;
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('app_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    try {
      const reply = await run(ctx, match, authorized);
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw host paths or settings content.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex app parity read failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

function appParityWriteRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, body: unknown, authorized: () => boolean) => Promise<AppParityReply>,
  errorCode: string,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { ctx.req.resume(); return; }
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('app_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    let body: unknown = {};
    try {
      const raw = (await readCappedBody(ctx.req, APP_PARITY_WRITE_MAX_BYTES)).toString('utf8').trim();
      if (raw.length > 0) body = JSON.parse(raw);
    } catch (err) {
      // telemetry-exempt: never log raw write payload.
      if (isBodyTooLarge(err)) {
        sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'payload_too_large' });
        return;
      }
      sendJson(ctx.res, 400, { error: 'invalid_body' });
      return;
    }
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJson(ctx.res, 403, { error: 'authorization_revoked' });
      return;
    }
    let committed = false;
    try {
      const reply = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () =>
        run(ctx, match, body, authorized),
      );
      committed = reply.committed === true;
      if (reply.status === 409 && (reply.body as { committed?: unknown } | null)?.committed === true) {
        sendJson(ctx.res, 409, reply.body);
        return;
      }
      if (!authorized()) {
        if (committed) {
          sendJson(ctx.res, 409, { error: 'authorization_revoked_after_commit', committed: true });
          return;
        }
        sendJson(ctx.res, 403, { error: 'authorization_revoked' });
        return;
      }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw host paths or settings content.
      if (!authorized()) {
        if (committed) {
          sendJson(ctx.res, 409, { error: 'authorization_revoked_after_commit', committed: true });
          return;
        }
        sendJson(ctx.res, 403, { error: 'authorization_revoked' });
        return;
      }
      appLog('core:annex', 'warn', 'Annex app parity write failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

let annexLegacyDefaultsHost: ReturnType<typeof createDefaultAnnexLegacyDefaultsHost> | null = null;
function getAnnexLegacyDefaults() {
  return (annexLegacyDefaultsHost ??= createDefaultAnnexLegacyDefaultsHost());
}

function legacyDefaultsReadRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, authorized: () => boolean) => Promise<LegacyDefaultsReply>,
  errorCode: string,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) return;
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJson(ctx.res, 403, { error: 'peer_role_not_allowed' });
      return;
    }
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('legacy_defaults_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    try {
      const reply = await run(ctx, match, authorized);
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw host paths or legacy defaults content.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex legacy defaults read failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

function legacyDefaultsWriteRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, authorized: () => boolean) => Promise<LegacyDefaultsReply>,
  errorCode: string,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { ctx.req.resume(); return; }
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJsonAndDrain(ctx.req, ctx.res, 403, { error: 'peer_role_not_allowed' });
      return;
    }
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('legacy_defaults_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    try {
      let rawText: string;
      try {
        rawText = (await readCappedBody(ctx.req, LEGACY_DEFAULTS_PARITY_LIMITS.maxBodyBytes)).toString('utf8').trim();
      } catch (error) {
        if (isBodyTooLarge(error)) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'body_too_large' }); return; }
        sendJsonAndDrain(ctx.req, ctx.res, 400, { error: 'invalid_body' });
        return;
      }
      if (rawText.length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          sendJsonAndDrain(ctx.req, ctx.res, 400, { error: 'invalid_body' });
          return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length > 0) {
          sendJsonAndDrain(ctx.req, ctx.res, 400, { error: 'invalid_body' });
          return;
        }
      }
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      const reply = await run(ctx, match, authorized);
      if (reply.status === 409 && (reply.body as { committed?: unknown } | null)?.committed === true) {
        sendJson(ctx.res, 409, reply.body);
        return;
      }
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw host paths or legacy defaults content.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex legacy defaults write failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

function decodeSafeId(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return isSafeRemoteConfigId(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

const handleLegacyDefaultsDescribeRoute = legacyDefaultsReadRoute(async (ctx, match, authorized) => {
  const projectId = decodeSafeId(match[1]);
  if (!projectId) return { status: 400, body: { error: 'invalid_id' } };
  const query = new URL(ctx.url, 'http://localhost').searchParams;
  if ([...query.keys()].length > 0) return { status: 400, body: { error: 'invalid_query' } };
  const project = await findProjectById(projectId);
  if (!authorized()) return { status: 403, body: { error: 'authorization_revoked' } };
  if (!project) return { status: 404, body: { error: 'project_not_found' } };
  return getAnnexLegacyDefaults().describeForRemote({ id: project.id, path: project.path }, authorized);
}, 'legacy_defaults_describe_failed');

const handleLegacyDefaultsPreviewImportRoute = legacyDefaultsReadRoute(async (ctx, match, authorized) => {
  const projectId = decodeSafeId(match[1]);
  if (!projectId) return { status: 400, body: { error: 'invalid_id' } };
  const query = new URL(ctx.url, 'http://localhost').searchParams;
  if ([...query.keys()].length > 0) return { status: 400, body: { error: 'invalid_query' } };
  const project = await findProjectById(projectId);
  if (!authorized()) return { status: 403, body: { error: 'authorization_revoked' } };
  if (!project) return { status: 404, body: { error: 'project_not_found' } };
  return getAnnexLegacyDefaults().previewImportForRemote({ id: project.id, path: project.path }, authorized);
}, 'legacy_defaults_preview_import_failed');

const handleLegacyDefaultsImportRoute = legacyDefaultsWriteRoute(async (_ctx, match, authorized) => {
  const projectId = decodeSafeId(match[1]);
  if (!projectId) return { status: 400, body: { error: 'invalid_id' } };
  const project = await findProjectById(projectId);
  if (!authorized()) return { status: 403, body: { error: 'authorization_revoked' } };
  if (!project) return { status: 404, body: { error: 'project_not_found' } };
  return getAnnexLegacyDefaults().importForRemote({ id: project.id, path: project.path }, authorized);
}, 'legacy_defaults_import_failed');

const handleLegacyDefaultsPreviewCopyRoute = legacyDefaultsReadRoute(async (ctx, match, authorized) => {
  const projectId = decodeSafeId(match[1]);
  const agentId = decodeSafeId(match[2]);
  if (!projectId || !agentId) return { status: 400, body: { error: 'invalid_id' } };
  const query = new URL(ctx.url, 'http://localhost').searchParams;
  if ([...query.keys()].length > 0) return { status: 400, body: { error: 'invalid_query' } };
  const project = await findProjectById(projectId);
  if (!authorized()) return { status: 403, body: { error: 'authorization_revoked' } };
  if (!project) return { status: 404, body: { error: 'project_not_found' } };
  return getAnnexLegacyDefaults().previewCopyForRemote({ id: project.id, path: project.path }, agentId, authorized);
}, 'legacy_defaults_preview_copy_failed');

const handleLegacyDefaultsCopyRoute = legacyDefaultsWriteRoute(async (_ctx, match, authorized) => {
  const projectId = decodeSafeId(match[1]);
  const agentId = decodeSafeId(match[2]);
  if (!projectId || !agentId) return { status: 400, body: { error: 'invalid_id' } };
  const project = await findProjectById(projectId);
  if (!authorized()) return { status: 403, body: { error: 'authorization_revoked' } };
  if (!project) return { status: 404, body: { error: 'project_not_found' } };
  return getAnnexLegacyDefaults().copyForRemote({ id: project.id, path: project.path }, agentId, authorized);
}, 'legacy_defaults_copy_failed');

const handleLegacyDefaultsPreviewCopyNewRoute = legacyDefaultsReadRoute(async (ctx, match, authorized) => {
  const projectId = decodeSafeId(match[1]);
  if (!projectId) return { status: 400, body: { error: 'invalid_id' } };
  const query = new URL(ctx.url, 'http://localhost').searchParams;
  for (const key of query.keys()) {
    if (key !== 'name' && key !== 'orchestrator') return { status: 400, body: { error: 'invalid_query' } };
  }
  const names = query.getAll('name');
  const orchestrators = query.getAll('orchestrator');
  if (names.length !== 1 || orchestrators.length > 1) return { status: 400, body: { error: 'invalid_query' } };
  const project = await findProjectById(projectId);
  if (!authorized()) return { status: 403, body: { error: 'authorization_revoked' } };
  if (!project) return { status: 404, body: { error: 'project_not_found' } };
  return getAnnexLegacyDefaults().previewCopyNewForRemote(
    { id: project.id, path: project.path },
    names[0],
    orchestrators.length === 1 ? orchestrators[0] : undefined,
    authorized,
  );
}, 'legacy_defaults_preview_copy_new_failed');

let annexConnectionsParityHost: ReturnType<typeof createDefaultAnnexConnectionsParityHost> | null = null;
function getAnnexConnectionsParity() {
  return (annexConnectionsParityHost ??= createDefaultAnnexConnectionsParityHost());
}

function connectionsParityReadRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, authorized: () => boolean) => Promise<ConnectionsParityReply>,
  errorCode: string,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) return;
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJson(ctx.res, 403, { error: 'peer_role_not_allowed' });
      return;
    }
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('connections_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    try {
      const reply = await run(ctx, match, authorized);
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw host paths or connection content.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex connections parity read failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

function parseStrictQuery(url: string, required: readonly string[], optional: readonly string[] = []): Record<string, string> | null {
  const query = new URL(url, 'http://localhost').searchParams;
  const allowed = new Set([...required, ...optional]);
  for (const key of query.keys()) {
    if (!allowed.has(key)) return null;
  }
  const out: Record<string, string> = {};
  for (const key of required) {
    const vals = query.getAll(key);
    if (vals.length !== 1) return null;
    out[key] = vals[0];
  }
  for (const key of optional) {
    const vals = query.getAll(key);
    if (vals.length > 1) return null;
    if (vals.length === 1) out[key] = vals[0];
  }
  return out;
}

const handleConnectionsBindingsRoute = connectionsParityReadRoute(async (ctx, _match, authorized) => {
  if (!parseStrictQuery(ctx.url, [])) return { status: 400, body: { error: 'invalid_query' } };
  return getAnnexConnectionsParity().readBindings(authorized);
}, 'connections_bindings_read_failed');

const handleConnectionsToolConnectionsRoute = connectionsParityReadRoute(async (ctx, _match, authorized) => {
  if (!parseStrictQuery(ctx.url, [])) return { status: 400, body: { error: 'invalid_query' } };
  return getAnnexConnectionsParity().readToolConnections(authorized);
}, 'connections_tool_connections_read_failed');

const handleConnectionsDispatcherLinksRoute = connectionsParityReadRoute(async (ctx, _match, authorized) => {
  if (!parseStrictQuery(ctx.url, [])) return { status: 400, body: { error: 'invalid_query' } };
  return getAnnexConnectionsParity().readDispatcherLinks(authorized);
}, 'connections_dispatcher_links_read_failed');

const handleConnectionsSourcesRoute = connectionsParityReadRoute(async (ctx, _match, authorized) => {
  const q = parseStrictQuery(ctx.url, ['agentId']);
  if (!q) return { status: 400, body: { error: 'invalid_query' } };
  return getAnnexConnectionsParity().readConnectionSources(q.agentId, authorized);
}, 'connections_sources_read_failed');

const handleConnectionsCardTargetsRoute = connectionsParityReadRoute(async (ctx, _match, authorized) => {
  const q = parseStrictQuery(ctx.url, ['agentId']);
  if (!q) return { status: 400, body: { error: 'invalid_query' } };
  return getAnnexConnectionsParity().readCardTargets(q.agentId, authorized);
}, 'connections_card_targets_read_failed');

const handleConnectionsCanvasTargetsRoute = connectionsParityReadRoute(async (ctx, _match, authorized) => {
  const q = parseStrictQuery(ctx.url, ['kind', 'targetId']);
  if (!q) return { status: 400, body: { error: 'invalid_query' } };
  return getAnnexConnectionsParity().readTargetCanvases(q.kind, q.targetId, authorized);
}, 'connections_canvas_targets_read_failed');

const handleConnectionsCanvasNavigationRoute = connectionsParityReadRoute(async (ctx, _match, authorized) => {
  const q = parseStrictQuery(ctx.url, ['kind', 'targetId'], ['projectId']);
  if (!q) return { status: 400, body: { error: 'invalid_query' } };
  return getAnnexConnectionsParity().readCanvasNavigation(q.kind, q.targetId, q.projectId, authorized);
}, 'connections_canvas_navigation_read_failed');

const handleConnectionsAgentTargetRoute = connectionsParityReadRoute(async (ctx, _match, authorized) => {
  const q = parseStrictQuery(ctx.url, ['agentId']);
  if (!q) return { status: 400, body: { error: 'invalid_query' } };
  return getAnnexConnectionsParity().readAgentTarget(q.agentId, authorized);
}, 'connections_agent_target_read_failed');

function connectionsParityWriteRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, body: unknown, authorized: () => boolean) => Promise<ConnectionsParityReply>,
  errorCode: string,
  options: { maxBytes?: number; readOnly?: boolean } = {},
) {
  const maxBytes = options.maxBytes ?? CONNECTIONS_PARITY_LIMITS.maxBodyBytes;
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { ctx.req.resume(); return; }
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJsonAndDrain(ctx.req, ctx.res, 403, { error: 'peer_role_not_allowed' });
      return;
    }
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('connections_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    let body: unknown;
    try {
      const rawText = (await readCappedBody(ctx.req, maxBytes)).toString('utf8').trim();
      if (!rawText) { sendJsonAndDrain(ctx.req, ctx.res, 400, { error: 'invalid_body' }); return; }
      body = JSON.parse(rawText);
    } catch (error) {
      // telemetry-exempt: bounded HTTP refusal; never log raw payload.
      if (isBodyTooLarge(error)) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'body_too_large' }); return; }
      sendJsonAndDrain(ctx.req, ctx.res, 400, { error: 'invalid_body' });
      return;
    }
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    try {
      const reply = options.readOnly
        ? await run(ctx, match, body, authorized)
        : await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () =>
            run(ctx, match, body, authorized),
          );
      if (reply.status === 409 && (reply.body as { committed?: unknown } | null)?.committed === true) {
        sendJson(ctx.res, 409, reply.body);
        return;
      }
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw host paths or connection content.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex connections parity write failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

const handleConnectionsGuidanceGetRoute = connectionsParityReadRoute(async (ctx, _match, authorized) => {
  const q = parseStrictQuery(ctx.url, ['agentId', 'targetId']);
  if (!q) return { status: 400, body: { error: 'invalid_query' } };
  return getAnnexConnectionsParity().readConnectionGuidance(q.agentId, q.targetId, authorized);
}, 'connections_guidance_read_failed');

const handleConnectionsToolCatalogGetRoute = connectionsParityReadRoute(async (ctx, _match, authorized) => {
  const q = parseStrictQuery(ctx.url, ['agentId', 'targetId']);
  if (!q) return { status: 400, body: { error: 'invalid_query' } };
  return getAnnexConnectionsParity().readConnectionToolCatalog(q.agentId, q.targetId, authorized);
}, 'connections_tool_catalog_read_failed');

const handleConnectionsGuidancePreviewRoute = connectionsParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexConnectionsParity().previewConnectionGuidanceForRemote(body, authorized),
  'connections_guidance_preview_failed',
  { maxBytes: CONNECTIONS_PARITY_LIMITS.maxGuidanceBodyBytes, readOnly: true },
);

const handleConnectionsGuidanceSaveRoute = connectionsParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexConnectionsParity().saveConnectionGuidanceForRemote(body, authorized),
  'connections_guidance_save_failed',
  { maxBytes: CONNECTIONS_PARITY_LIMITS.maxGuidanceBodyBytes },
);

const handleConnectionsInstructionsSetRoute = connectionsParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexConnectionsParity().setWireInstructionsForRemote(body, authorized),
  'connections_instructions_set_failed',
  { maxBytes: CONNECTIONS_PARITY_LIMITS.maxGuidanceBodyBytes },
);

const handleConnectionsCardAddRoute = connectionsParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexConnectionsParity().addCardConnectionForRemote(body, authorized),
  'connections_card_add_failed',
);

const handleConnectionsMakeTwoWayRoute = connectionsParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexConnectionsParity().makeTwoWayForRemote(body, authorized),
  'connections_make_two_way_failed',
);

const handleConnectionsDisabledToolsSetRoute = connectionsParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexConnectionsParity().setDisabledToolsForRemote(body, authorized),
  'connections_disabled_tools_set_failed',
);

const handleConnectionsLocalWakeSetRoute = connectionsParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexConnectionsParity().setLocalWakeForRemote(body, authorized),
  'connections_local_wake_set_failed',
);

const handleConnectionsSourceRemoveRoute = connectionsParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexConnectionsParity().removeConnectionSourceForRemote(body, authorized),
  'connections_source_remove_failed',
);

const handleConnectionsRemoteToolsSetRoute = connectionsParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexConnectionsParity().setToolsAcrossMachinesForRemote(body, authorized),
  'connections_remote_tools_set_failed',
);

const handleConnectionsRemoteSourceRemoveRoute = connectionsParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexConnectionsParity().removeRemoteSourceForRemote(body, authorized),
  'connections_remote_source_remove_failed',
);

const handleConnectionsBindRoute = connectionsParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexConnectionsParity().bindWireForRemote(body, authorized),
  'connections_bind_failed',
);

const handleConnectionsUnbindRoute = connectionsParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexConnectionsParity().unbindWireForRemote(body, authorized),
  'connections_unbind_failed',
);

let annexDispatcherParityHost: ReturnType<typeof createDefaultAnnexDispatcherParityHost> | null = null;
function getAnnexDispatcherParity() {
  return (annexDispatcherParityHost ??= createDefaultAnnexDispatcherParityHost());
}

function decodeSafeDispatcherId(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return isSafeRemoteDispatcherId(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function dispatcherParityReadRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, authorized: () => boolean) => Promise<DispatcherParityReply>,
  errorCode: string,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) return;
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJson(ctx.res, 403, { error: 'peer_role_not_allowed' });
      return;
    }
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('dispatcher_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    try {
      const reply = await run(ctx, match, authorized);
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw host paths or card/setup content.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex dispatcher parity read failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

function dispatcherParityWriteRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, body: unknown, authorized: () => boolean) => Promise<DispatcherParityReply>,
  errorCode: string,
  maxBodyBytes: number,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { ctx.req.resume(); return; }
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJsonAndDrain(ctx.req, ctx.res, 403, { error: 'peer_role_not_allowed' });
      return;
    }
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('dispatcher_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    let body: unknown = {};
    try {
      const raw = (await readCappedBody(ctx.req, maxBodyBytes)).toString('utf8').trim();
      if (raw.length > 0) body = JSON.parse(raw);
    } catch (error) {
      if (isBodyTooLarge(error)) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'body_too_large' }); return; }
      sendJsonAndDrain(ctx.req, ctx.res, 400, { error: 'invalid_body' });
      return;
    }
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    try {
      const reply = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () =>
        run(ctx, match, body, authorized),
      );
      if (reply.status === 409 && (reply.body as { committed?: unknown } | null)?.committed === true) {
        sendJson(ctx.res, 409, reply.body);
        return;
      }
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw host paths or card/setup content.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex dispatcher parity write failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

const handleDispatcherConnectableAgentsRoute = dispatcherParityReadRoute(async (ctx, _match, authorized) => {
  const query = new URL(ctx.url, 'http://localhost').searchParams;
  if ([...query.keys()].length > 0) return { status: 400, body: { error: 'invalid_query' } };
  return getAnnexDispatcherParity().listConnectableAgentsForRemote(authorized);
}, 'dispatcher_connectable_agents_failed');

const handleDispatcherAgentCardGetRoute = dispatcherParityReadRoute(async (ctx, match, authorized) => {
  const agentId = decodeSafeDispatcherId(match[1]);
  if (!agentId) return { status: 400, body: { error: 'invalid_id' } };
  const query = new URL(ctx.url, 'http://localhost').searchParams;
  if ([...query.keys()].length > 0) return { status: 400, body: { error: 'invalid_query' } };
  return getAnnexDispatcherParity().readAgentCardForRemote(agentId, authorized);
}, 'dispatcher_agent_card_read_failed');

const handleDispatcherAgentCardSaveRoute = dispatcherParityWriteRoute(async (_ctx, match, body, authorized) => {
  const agentId = decodeSafeDispatcherId(match[1]);
  if (!agentId) return { status: 400, body: { error: 'invalid_id' } };
  return getAnnexDispatcherParity().saveAgentCardForRemote(agentId, body, authorized);
}, 'dispatcher_agent_card_save_failed', DISPATCHER_PARITY_LIMITS.maxCardBodyBytes);

const handleDispatcherTeachingRoute = dispatcherParityReadRoute(async (ctx, _match, authorized) => {
  const query = new URL(ctx.url, 'http://localhost').searchParams;
  if ([...query.keys()].length > 0) return { status: 400, body: { error: 'invalid_query' } };
  return getAnnexDispatcherParity().readTeachingForRemote(authorized);
}, 'dispatcher_teaching_failed');

const handleDispatcherCheckBehaviorRoute = dispatcherParityReadRoute(async (ctx, _match, authorized) => {
  const query = new URL(ctx.url, 'http://localhost').searchParams;
  for (const key of query.keys()) {
    if (key !== 'provider' && key !== 'level') return { status: 400, body: { error: 'invalid_query' } };
  }
  const providers = query.getAll('provider');
  const levels = query.getAll('level');
  if (providers.length !== 1 || levels.length !== 1) return { status: 400, body: { error: 'invalid_query' } };
  return getAnnexDispatcherParity().checkBehaviorForRemote(providers[0], levels[0], authorized);
}, 'dispatcher_check_behavior_failed');

const handleDispatcherSetupStatusRoute = dispatcherParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexDispatcherParity().setSetupStatusForRemote(body, authorized),
  'dispatcher_setup_status_failed',
  DISPATCHER_PARITY_LIMITS.maxSmallBodyBytes,
);

const handleDispatcherCompleteSetupRoute = dispatcherParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexDispatcherParity().completeSetupForRemote(body, authorized),
  'dispatcher_complete_setup_failed',
  DISPATCHER_PARITY_LIMITS.maxSetupBodyBytes,
);

const handleDispatcherTryPersonalityRoute = dispatcherParityWriteRoute(
  (ctx, _match, body, authorized) => getAnnexDispatcherParity().tryPersonalityForRemote(body, ctx.principal.fingerprint, authorized),
  'dispatcher_try_personality_failed',
  DISPATCHER_PARITY_LIMITS.maxCardBodyBytes,
);

const handleDispatcherLeadGetRoute = dispatcherParityReadRoute(async (ctx, _match, authorized) => {
  const query = new URL(ctx.url, 'http://localhost').searchParams;
  if ([...query.keys()].length > 0) return { status: 400, body: { error: 'invalid_query' } };
  return getAnnexDispatcherParity().readLeadForRemote(authorized);
}, 'dispatcher_lead_read_failed');

const handleDispatcherLeadSetRoute = dispatcherParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexDispatcherParity().setLeadForRemote(body, authorized),
  'dispatcher_lead_set_failed',
  DISPATCHER_PARITY_LIMITS.maxSmallBodyBytes,
);

const handleDispatcherLeadTakeBackRoute = dispatcherParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexDispatcherParity().takeBackFromLeadForRemote(body, authorized),
  'dispatcher_lead_take_back_failed',
  DISPATCHER_PARITY_LIMITS.maxSmallBodyBytes,
);

const handleDispatcherLeadFollowAgainRoute = dispatcherParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexDispatcherParity().followLeadAgainForRemote(body, authorized),
  'dispatcher_lead_follow_again_failed',
  DISPATCHER_PARITY_LIMITS.maxSmallBodyBytes,
);

const handleDispatcherLeadOutboxRoute = dispatcherParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexDispatcherParity().queueForLeadForRemote(body, authorized),
  'dispatcher_lead_outbox_failed',
  DISPATCHER_PARITY_LIMITS.maxLeadOutboxBodyBytes,
);

let annexAppParityHost: ReturnType<typeof createDefaultAnnexAppParityHost> | null = null;
function getAnnexAppParity() {
  return (annexAppParityHost ??= createDefaultAnnexAppParityHost({
    broadcastSnapshotRefresh: () => broadcastSnapshotRefresh(),
    broadcastThemeChanged: () => broadcastThemeChanged(),
  }));
}

const handleAppLoggingSettingsGetRoute = appParityReadRoute(
  (_ctx, _match, authorized) => getAnnexAppParity().readLoggingSettings(authorized),
  'logging_settings_read_failed',
);
const handleAppLoggingSettingsPatchRoute = appParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexAppParity().saveLoggingSettings(body, authorized),
  'logging_settings_write_failed',
);
const handleAppLoggingNamespacesRoute = appParityReadRoute(
  (_ctx, _match, authorized) => getAnnexAppParity().readLoggingNamespaces(authorized),
  'logging_namespaces_failed',
);
const handleAppThemeGetRoute = appParityReadRoute(
  (_ctx, _match, authorized) => getAnnexAppParity().readTheme(authorized),
  'theme_read_failed',
);
const handleAppThemeSaveRoute = appParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexAppParity().saveTheme(body, authorized),
  'theme_write_failed',
);
const handleAppOrchestratorsGetRoute = appParityReadRoute(
  (_ctx, _match, authorized) => getAnnexAppParity().readOrchestratorSettings(authorized),
  'orchestrator_settings_read_failed',
);
const handleAppOrchestratorsPatchRoute = appParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexAppParity().saveOrchestratorSettings(body, authorized),
  'orchestrator_settings_write_failed',
);
const handleAppOrchestratorHookServerRoute = appParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexAppParity().setOrchestratorHookServer(body, authorized),
  'orchestrator_hook_server_failed',
);
const handleAppHeadlessSettingsGetRoute = appParityReadRoute(
  (_ctx, _match, authorized) => getAnnexAppParity().readHeadlessSettings(authorized),
  'headless_settings_read_failed',
);
const handleAppHeadlessSettingsPatchRoute = appParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexAppParity().saveHeadlessSettings(body, authorized),
  'headless_settings_write_failed',
);
const handleAppDefaultAccessGetRoute = appParityReadRoute(
  (_ctx, _match, authorized) => getAnnexAppParity().readDefaultAccess(authorized),
  'default_access_read_failed',
);
const handleAppDefaultAccessSetRoute = appParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexAppParity().setDefaultAccess(body, authorized),
  'default_access_write_failed',
);
const handleAppOrchestrationSettingsGetRoute = appParityReadRoute(
  (_ctx, _match, authorized) => getAnnexAppParity().readOrchestrationSettings(authorized),
  'orchestration_settings_read_failed',
);
const handleAppOrchestrationSettingsPatchRoute = appParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexAppParity().saveOrchestrationSettings(body, authorized),
  'orchestration_settings_write_failed',
);
const handleAppSessionSettingsGetRoute = appParityReadRoute(
  (_ctx, _match, authorized) => getAnnexAppParity().readSessionSettings(authorized),
  'session_settings_read_failed',
);
const handleAppSessionSettingsPatchRoute = appParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexAppParity().saveSessionSettings(body, authorized),
  'session_settings_write_failed',
);
const handleAppExperimentalSettingsGetRoute = appParityReadRoute(
  (_ctx, _match, authorized) => getAnnexAppParity().readExperimentalSettings(authorized),
  'experimental_settings_read_failed',
);
const handleAppUsageSummaryGetRoute = appParityReadRoute(
  (ctx, _match, authorized) => getAnnexAppParity().readUsageSummary(new URL(ctx.url, 'http://localhost').searchParams, authorized),
  'usage_summary_failed',
);
const handleAppSoundPacksGetRoute = appParityReadRoute(
  (_ctx, _match, authorized) => getAnnexAppParity().readSoundPacks(authorized),
  'sound_packs_read_failed',
);
const handleAppSoundPackDeleteRoute = appParityWriteRoute(
  (_ctx, match, body, authorized) => getAnnexAppParity().deleteSoundPack(match[1], body, authorized),
  'sound_pack_delete_failed',
);
const handleAppUpdateStatusGetRoute = appParityReadRoute(
  (_ctx, _match, authorized) => getAnnexAppParity().readUpdateStatus(authorized),
  'update_status_read_failed',
);
const handleAppFeedbackStatusGetRoute = appParityReadRoute(
  (_ctx, _match, authorized) => getAnnexAppParity().readFeedbackStatus(authorized),
  'feedback_status_read_failed',
);
const handleAppFeedbackConnectRoute = appParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexAppParity().connectFeedback(body, authorized),
  'feedback_connect_failed',
);
const handleAppFeedbackDisconnectRoute = appParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexAppParity().disconnectFeedback(body, authorized),
  'feedback_disconnect_failed',
);
const handleAppFeedbackHeldReleaseRoute = appParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexAppParity().releaseHeldFeedback(body, authorized),
  'feedback_release_held_failed',
);
const handleAppFeedbackHeldClearRoute = appParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexAppParity().clearHeldFeedback(body, authorized),
  'feedback_clear_held_failed',
);

let annexSettingsParityHost: ReturnType<typeof createDefaultAnnexSettingsParityHost> | null = null;
function getAnnexSettingsParity() {
  return (annexSettingsParityHost ??= createDefaultAnnexSettingsParityHost());
}

const handleAnnexSettingsGetRoute = appParityReadRoute(
  (_ctx, _match, authorized) => getAnnexSettingsParity().readAnnexSettings(authorized),
  'annex_settings_read_failed',
);
const handleAnnexNetworkMembersGetRoute = appParityReadRoute(
  (_ctx, _match, authorized) => getAnnexSettingsParity().listNetworkMembers(authorized),
  'annex_network_members_read_failed',
);
const handleAnnexDeviceRenameRoute = appParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexSettingsParity().renameDevice(body, authorized),
  'annex_device_rename_failed',
);

let annexTelemetryParityHost: ReturnType<typeof createDefaultAnnexTelemetryParityHost> | null = null;
function getAnnexTelemetryParity() {
  return (annexTelemetryParityHost ??= createDefaultAnnexTelemetryParityHost(() => broadcastSnapshotRefresh()));
}

function telemetryParityReadRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, authorized: () => boolean) => Promise<TelemetryParityReply>,
  errorCode: string,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) return;
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJson(ctx.res, 403, { error: 'peer_role_not_allowed' });
      return;
    }
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('telemetry_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    try {
      const reply = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () =>
        run(ctx, match, authorized),
      );
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw telemetry settings, paths or secrets.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex telemetry parity read failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

function telemetryParityWriteRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, body: unknown, authorized: () => boolean) => Promise<TelemetryParityReply>,
  errorCode: string,
  maxBodyBytes = TELEMETRY_PARITY_WRITE_MAX_BYTES,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { ctx.req.resume(); return; }
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJsonAndDrain(ctx.req, ctx.res, 403, { error: 'peer_role_not_allowed' });
      return;
    }
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('telemetry_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    let body: unknown = {};
    try {
      const raw = (await readCappedBody(ctx.req, maxBodyBytes)).toString('utf8').trim();
      if (raw.length > 0) body = JSON.parse(raw);
    } catch (err) {
      // telemetry-exempt: never log raw telemetry write payload.
      if (isBodyTooLarge(err)) {
        sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'payload_too_large' });
        return;
      }
      sendJson(ctx.res, 400, { error: 'invalid_body' });
      return;
    }
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    let committed = false;
    try {
      const reply = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () =>
        run(ctx, match, body, authorized),
      );
      committed = reply.committed === true;
      if (reply.status === 409 && (reply.body as { committed?: unknown } | null)?.committed === true) {
        sendJson(ctx.res, 409, reply.body);
        return;
      }
      if (!authorized()) {
        if (committed) {
          sendJson(ctx.res, 409, { error: 'authorization_revoked_after_commit', committed: true });
          return;
        }
        sendJson(ctx.res, 403, { error: 'authorization_revoked' });
        return;
      }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw telemetry settings, paths or secrets.
      if (!authorized()) {
        if (committed) {
          sendJson(ctx.res, 409, { error: 'authorization_revoked_after_commit', committed: true });
          return;
        }
        sendJson(ctx.res, 403, { error: 'authorization_revoked' });
        return;
      }
      appLog('core:annex', 'warn', 'Annex telemetry parity write failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

const handleAppTelemetryStatusGetRoute = telemetryParityReadRoute(
  (_ctx, _match, authorized) => getAnnexTelemetryParity().readStatus(authorized),
  'telemetry_status_read_failed',
);
const handleAppTelemetryPreviewGetRoute = telemetryParityReadRoute(
  (_ctx, _match, authorized) => getAnnexTelemetryParity().readPreview(authorized),
  'telemetry_preview_read_failed',
);
const handleAppTelemetrySaveAzureRoute = telemetryParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexTelemetryParity().saveAzure(body, authorized),
  'telemetry_save_azure_failed',
  TELEMETRY_PARITY_SAVE_AZURE_MAX_BYTES,
);
const handleAppTelemetryClearAzureRoute = telemetryParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexTelemetryParity().clearAzure(body, authorized),
  'telemetry_clear_azure_failed',
);
const handleAppTelemetrySaveOtlpRoute = telemetryParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexTelemetryParity().saveOtlp(body, authorized),
  'telemetry_save_otlp_failed',
  TELEMETRY_PARITY_SAVE_OTLP_MAX_BYTES,
);
const handleAppTelemetryClearOtlpRoute = telemetryParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexTelemetryParity().clearOtlp(body, authorized),
  'telemetry_clear_otlp_failed',
);
const handleAppTelemetrySetFilterRoute = telemetryParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexTelemetryParity().setFilter(body, authorized),
  'telemetry_set_filter_failed',
);
const handleAppTelemetrySetAdvancedRoute = telemetryParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexTelemetryParity().setAdvanced(body, authorized),
  'telemetry_set_advanced_failed',
);
const handleAppTelemetrySendTestRoute = telemetryParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexTelemetryParity().sendTest(body, authorized),
  'telemetry_send_test_failed',
);
const handleAppTelemetryResetIdRoute = telemetryParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexTelemetryParity().resetInstallId(body, authorized),
  'telemetry_reset_id_failed',
);
const handleAppTelemetryClearOfflineRoute = telemetryParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexTelemetryParity().clearOfflineQueue(body, authorized),
  'telemetry_clear_offline_failed',
);
const handleAppTelemetryDeleteLocalDataRoute = telemetryParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexTelemetryParity().deleteLocalData(body, authorized),
  'telemetry_delete_local_data_failed',
);
const handleAppTelemetryResumeRoute = telemetryParityWriteRoute(
  (_ctx, _match, body, authorized) => getAnnexTelemetryParity().resumeExport(body, authorized),
  'telemetry_resume_failed',
);
const handleAppTelemetryBackfillOfferRoute = telemetryParityReadRoute(
  (_ctx, match, authorized) => getAnnexTelemetryParity().readBackfillOffer(match[1], authorized),
  'telemetry_backfill_offer_failed',
);
const handleAppTelemetryBackfillStartRoute = telemetryParityWriteRoute(
  (_ctx, match, body, authorized) => getAnnexTelemetryParity().startBackfill(match[1], body, authorized),
  'telemetry_backfill_start_failed',
);
const handleAppTelemetryBackfillStatusRoute = telemetryParityReadRoute(
  (_ctx, match, authorized) => getAnnexTelemetryParity().readBackfillStatus(match[1], authorized),
  'telemetry_backfill_status_failed',
);
const handleAppTelemetryBackfillCancelRoute = telemetryParityWriteRoute(
  (_ctx, match, body, authorized) => getAnnexTelemetryParity().cancelBackfill(match[1], body, authorized),
  'telemetry_backfill_cancel_failed',
);
const handleAppTelemetryBackfillDismissRoute = telemetryParityWriteRoute(
  (_ctx, match, body, authorized) => getAnnexTelemetryParity().dismissBackfill(match[1], body, authorized),
  'telemetry_backfill_dismiss_failed',
);

const MANAGED_READ_BODY_MAX_BYTES = 128 * 1024;
let annexManagedReadsHost: ReturnType<typeof import('./annex-managed-reads').createDefaultAnnexManagedReadsHost> | null = null;
async function getAnnexManagedReads() {
  if (!annexManagedReadsHost) {
    const mod = await import('./annex-managed-reads');
    annexManagedReadsHost = mod.createDefaultAnnexManagedReadsHost();
  }
  return annexManagedReadsHost;
}

function managedReadRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, authorized: () => boolean, body?: unknown) => Promise<ManagedReadsReply>,
  errorCode: string,
  withBody = false,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { if (withBody) ctx.req.resume(); return; }
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => !!server && server === tlsServer && generation === serverGeneration && pairing.current()
      && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
      && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('managed_read_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    let body: unknown;
    if (withBody) {
      try {
        const raw = (await readCappedBody(ctx.req, MANAGED_READ_BODY_MAX_BYTES)).toString('utf8').trim();
        if (raw.length > 0) body = JSON.parse(raw);
      } catch (err) {
        // telemetry-exempt: never log raw preview setup or settings payloads.
        if (isBodyTooLarge(err)) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'payload_too_large' }); return; }
        sendJson(ctx.res, 400, { error: 'invalid_body' });
        return;
      }
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    }
    try {
      const reply = withBody ? await run(ctx, match, authorized, body) : await run(ctx, match, authorized);
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw host paths or managed part content.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex managed read failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

const handleManagedPartsListRoute = managedReadRoute(
  async (ctx, _match, authorized) => (await getAnnexManagedReads()).listParts(new URL(ctx.url, 'http://localhost').searchParams, authorized),
  'managed_parts_list_failed',
);
const handleManagedPartGetRoute = managedReadRoute(
  async (_ctx, match, authorized) => (await getAnnexManagedReads()).getPart(match[1], authorized),
  'managed_part_read_failed',
);
const handleManagedPartConsumersRoute = managedReadRoute(
  async (_ctx, match, authorized) => (await getAnnexManagedReads()).consumers(match[1], authorized),
  'managed_part_consumers_failed',
);
const handleManagedModelEffortsRoute = managedReadRoute(
  async (ctx, _match, authorized) => (await getAnnexManagedReads()).modelEfforts(new URL(ctx.url, 'http://localhost').searchParams, authorized),
  'managed_model_efforts_failed',
);
const handleManagedProjectTemplatesRoute = managedReadRoute(
  async (_ctx, _match, authorized) => (await getAnnexManagedReads()).projectTemplates(authorized),
  'managed_project_templates_failed',
);
const handleManagedProjectGitExcludesRoute = managedReadRoute(
  async (_ctx, match, authorized) => (await getAnnexManagedReads()).projectGitExcludes(match[1], authorized),
  'managed_project_git_excludes_failed',
);
const handleManagedProjectPartsRoute = managedReadRoute(
  async (_ctx, match, authorized) => (await getAnnexManagedReads()).projectParts(match[1], authorized),
  'managed_project_parts_failed',
);
const handleManagedPreviewDraftRoute = managedReadRoute(
  async (_ctx, match, authorized, body) => (await getAnnexManagedReads()).previewDraft(match[1], body, authorized),
  'managed_preview_draft_failed',
  true,
);
const handleManagedPreviewRoute = managedReadRoute(
  async (_ctx, match, authorized, body) => (await getAnnexManagedReads()).preview(match[1], match[2], body, authorized),
  'managed_preview_failed',
  true,
);
const handleManagedPreviewUnmanageRoute = managedReadRoute(
  async (_ctx, match, authorized) => (await getAnnexManagedReads()).previewUnmanage(match[1], match[2], authorized),
  'managed_preview_unmanage_failed',
);
const handleManagedPreviewConvertRoute = managedReadRoute(
  async (_ctx, match, authorized) => (await getAnnexManagedReads()).previewConvert(match[1], match[2], authorized),
  'managed_preview_convert_failed',
);
const handleManagedPersonaCopiesRoute = managedReadRoute(
  async (_ctx, match, authorized) => (await getAnnexManagedReads()).personaCopies(match[1], match[2], authorized),
  'managed_persona_copies_failed',
);

let annexManagedWritesHost: ReturnType<typeof import('./annex-managed-writes').createDefaultAnnexManagedWritesHost> | null = null;
async function getAnnexManagedWrites() {
  if (!annexManagedWritesHost) {
    const mod = await import('./annex-managed-writes');
    annexManagedWritesHost = mod.createDefaultAnnexManagedWritesHost();
  }
  return annexManagedWritesHost;
}

function managedWriteRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, body: unknown, authorized: () => boolean, peerFingerprint: string) => Promise<ManagedWritesReply>,
  errorCode: string,
  maxBodyBytes: number = MANAGED_WRITES_LIMITS.maxWriteBodyBytes,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { ctx.req.resume(); return; }
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const initialPeer = findPairedPeer(principal.fingerprint);
    if (!initialPeer || !annexPeers.controlsThisMachine(initialPeer)) {
      sendJsonAndDrain(ctx.req, ctx.res, 403, { error: 'peer_role_not_allowed' });
      return;
    }
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('managed_write_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    let body: unknown;
    try {
      const raw = (await readCappedBody(ctx.req, maxBodyBytes)).toString('utf8').trim();
      if (raw.length > 0) body = JSON.parse(raw);
    } catch (err) {
      // telemetry-exempt: never log raw managed part, template or agent write payloads.
      if (isBodyTooLarge(err)) {
        sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'payload_too_large' });
        return;
      }
      sendJson(ctx.res, 400, { error: 'invalid_body' });
      return;
    }
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJson(ctx.res, 403, { error: 'authorization_revoked' });
      return;
    }
    try {
      const reply = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () =>
        run(ctx, match, body, authorized, principal.fingerprint),
      );
      if (reply.status === 409 && (reply.body as { committed?: unknown } | null)?.committed === true) {
        sendJson(ctx.res, 409, reply.body);
        return;
      }
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw host paths or managed part content.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex managed write failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

const managedHookRemote = new PluginHookRemote();
const handleManagedHooksRoute = managedWriteRoute(async (ctx, match, body, authorized, principal) => {
  if (!isRemoteHookRequest(body)) return { status: 400, body: { error: 'managed_hooks_invalid' } };
  const project = await findProjectById(decodeURIComponent(match[1]));
  const agentId = decodeURIComponent(match[2]);
  if (!project || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(agentId)) return { status: 404, body: { error: 'managed_hooks_unavailable' } };
  const current = () => {
    if (!authorized() || ctx.signal?.aborted) throw new Error('managed_hooks_authorization_revoked');
    ctx.assertRecoveryCurrent?.();
  };
  current();
  const { managedAgents } = await import('./managed-agents');
  const host = managedAgents(), server = tlsServer, generation = serverGeneration, pairing = humanPairings.capture(principal);
  const authority = () => {
    const peer = findPairedPeer(principal);
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current() || !peer
      || !annexPeers.controlsThisMachine(peer) || !stillAuthorized(ctx.principal, authorizerDeps)) throw new Error('managed_hooks_authorization_revoked');
  };
  try {
    const result = await managedHookRemote.request(principal, `${project.id}:${agentId}`, body, {
      status: () => host.listPluginHooks(project.path, agentId),
      action: request => host.pluginHookAction(project.path, agentId, request, `annex:${principal}`, current),
    }, current, authority);
    current();
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > HOOK_REMOTE_LIMITS.replyBytes) return { status: 409, body: { error: 'managed_hooks_unavailable' } };
    return { status: 200, body: result };
  } catch { // telemetry-exempt: no script, native path, binding or backend error enters Annex metadata/logs
    current(); return { status: 409, body: { error: 'managed_hooks_stale_or_unsupported' } };
  }
}, 'managed_hooks_unavailable', HOOK_REMOTE_LIMITS.requestBytes);

const handleManagedPartCreateRoute = managedWriteRoute(
  async (_ctx, _match, body, authorized) => (await getAnnexManagedWrites()).createPart(body, authorized),
  'managed_part_create_failed',
  MANAGED_WRITES_LIMITS.maxPartWriteBodyBytes,
);
const handleManagedPartUpdateRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).updatePart(match[1], body, authorized),
  'managed_part_update_failed',
  MANAGED_WRITES_LIMITS.maxPartWriteBodyBytes,
);
const handleManagedPartForkRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).forkPart(match[1], body, authorized),
  'managed_part_fork_failed',
);
const handleManagedPartDeleteRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).deletePart(match[1], body, authorized),
  'managed_part_delete_failed',
);
const handleManagedPartRestoreRevisionRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).restorePartRevision(match[1], body, authorized),
  'managed_part_restore_failed',
);
const handleManagedTemplateDeleteRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).deleteTemplate(match[1], body, authorized),
  'managed_template_delete_failed',
  MANAGED_WRITES_LIMITS.maxEmptyBodyBytes,
);
const handleManagedTemplateFromAgentRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).templateFromAgent(match[1], match[2], body, authorized),
  'managed_template_from_agent_failed',
);
const handleManagedAgentCreateRoute = managedWriteRoute(
  async (_ctx, match, body, authorized, peerFingerprint) => (await getAnnexManagedWrites()).createAgent(match[1], body, authorized, peerFingerprint),
  'managed_agent_create_failed',
);
const handleManagedAgentConvertRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).convertAgent(match[1], match[2], body, authorized),
  'managed_agent_convert_failed',
);
const handleManagedAgentUnmanageRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).unmanageAgent(match[1], match[2], body, authorized),
  'managed_agent_unmanage_failed',
);
const handleManagedAgentApplySettingsRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).applySettings(match[1], match[2], body, authorized),
  'managed_agent_apply_settings_failed',
);
const handleManagedAgentClubhouseFeaturesRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).setClubhouseFeatures(match[1], match[2], body, authorized),
  'managed_agent_clubhouse_features_failed',
);
const handleManagedAgentRemovePersonaCopiesRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).removePersonaCopies(match[1], match[2], body, authorized),
  'managed_agent_remove_persona_copies_failed',
);
const handleManagedProjectPartReviewRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).reviewProjectPart(match[1], body, authorized),
  'managed_project_part_review_failed',
);
const handleManagedProjectPartAddRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).addProjectPart(match[1], body, authorized),
  'managed_project_part_add_failed',
);
const handleManagedProjectPartUpdateRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).updateProjectPart(match[1], match[2], body, authorized),
  'managed_project_part_update_failed',
);
const handleManagedProjectPartKeepRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).keepProjectPart(match[1], match[2], body, authorized),
  'managed_project_part_keep_failed',
);
const handleManagedProjectTemplateReviewRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).reviewProjectTemplate(match[1], body, authorized),
  'managed_project_template_review_failed',
);
const handleManagedProjectTemplateAddRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).addProjectTemplate(match[1], body, authorized),
  'managed_project_template_add_failed',
);
const handleManagedProjectTemplateUpdateRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).updateProjectTemplate(match[1], match[2], body, authorized),
  'managed_project_template_update_failed',
);
const handleManagedProjectTemplateKeepRoute = managedWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexManagedWrites()).keepProjectTemplate(match[1], match[2], body, authorized),
  'managed_project_template_keep_failed',
);

const GROUP_PARITY_BODY_MAX_BYTES = 128 * 1024;
let annexGroupParityHost: ReturnType<typeof import('./annex-group-parity').createDefaultAnnexGroupParityHost> | null = null;
async function getAnnexGroupParity() {
  if (!annexGroupParityHost) {
    const mod = await import('./annex-group-parity');
    annexGroupParityHost = mod.createDefaultAnnexGroupParityHost();
  }
  return annexGroupParityHost;
}

function groupParityReadRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, authorized: () => boolean, body?: unknown) => Promise<GroupParityReply>,
  errorCode: string,
  withBody = false,
  maxBodyBytes = GROUP_PARITY_BODY_MAX_BYTES,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { if (withBody) ctx.req.resume(); return; }
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('group_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    let body: unknown;
    if (withBody) {
      try {
        const raw = (await readCappedBody(ctx.req, maxBodyBytes)).toString('utf8').trim();
        if (raw.length > 0) body = JSON.parse(raw);
      } catch (err) {
        // telemetry-exempt: never log raw preview payloads.
        if (isBodyTooLarge(err)) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'payload_too_large' }); return; }
        sendJson(ctx.res, 400, { error: 'invalid_body' });
        return;
      }
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    }
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    try {
      const reply = withBody ? await run(ctx, match, authorized, body) : await run(ctx, match, authorized);
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw host paths or group content.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex group parity read failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

const handleGroupParityListRoute = groupParityReadRoute(
  async (ctx, _match, authorized) => (await getAnnexGroupParity()).listGroups(new URL(ctx.url, 'http://localhost').searchParams, authorized),
  'group_list_failed',
);
const handleGroupParityHostViewRoute = groupParityReadRoute(
  async (_ctx, match, authorized) => (await getAnnexGroupParity()).getGroup(match[1], authorized),
  'group_get_failed',
);
const handleGroupParityScopeOptionsRoute = groupParityReadRoute(
  async (_ctx, _match, authorized) => (await getAnnexGroupParity()).scopeOptions(authorized),
  'group_scope_options_failed',
);
const handleGroupParityOperationsRoute = groupParityReadRoute(
  async (_ctx, match, authorized) => (await getAnnexGroupParity()).operations(match[1], authorized),
  'group_operations_failed',
);
const handleGroupParityRetentionGetRoute = groupParityReadRoute(
  async (_ctx, match, authorized) => (await getAnnexGroupParity()).getRetention(match[1], authorized),
  'group_retention_read_failed',
);
const handleGroupParityEstimateTrimRoute = groupParityReadRoute(
  async (ctx, match, authorized) => (await getAnnexGroupParity()).estimateTrim(match[1], new URL(ctx.url, 'http://localhost').searchParams, authorized),
  'group_estimate_trim_failed',
);
const handleGroupParityMembersRoute = groupParityReadRoute(
  async (_ctx, match, authorized) => (await getAnnexGroupParity()).listMembers(match[1], authorized),
  'group_members_read_failed',
);
const handleGroupParityPreviewAutoJoinRoute = groupParityReadRoute(
  async (_ctx, _match, authorized, body) => (await getAnnexGroupParity()).previewAutoJoin(body, authorized),
  'group_preview_auto_join_failed',
  true,
  GROUP_PARITY_MEMBERSHIP_BODY_MAX_BYTES,
);
const handleGroupParityCoverageRoute = groupParityReadRoute(
  async (ctx, _match, authorized) => (await getAnnexGroupParity()).getCoverage(new URL(ctx.url, 'http://localhost').searchParams, authorized),
  'group_coverage_read_failed',
);
const handleGroupParityRosterRoute = groupParityReadRoute(
  async (_ctx, match, authorized) => (await getAnnexGroupParity()).getRoster(match[1], authorized),
  'group_roster_read_failed',
);
const handleGroupParityCreateHostsRoute = groupParityReadRoute(
  async (_ctx, _match, authorized) => (await getAnnexGroupParity()).listCreateHosts(authorized),
  'group_create_hosts_failed',
);

let annexGoobersParityHost: ReturnType<typeof import('./annex-goobers-parity').createDefaultAnnexGoobersParityHost> | null = null;
async function getAnnexGoobersParity() {
  if (!annexGoobersParityHost) {
    const mod = await import('./annex-goobers-parity');
    annexGoobersParityHost = mod.createDefaultAnnexGoobersParityHost();
  }
  return annexGoobersParityHost;
}

function goobersParityRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, body: unknown, authorized: () => boolean) => Promise<GoobersParityReply>,
  errorCode: string,
  options: { withBody?: boolean; maxBodyBytes?: number } = {},
) {
  const withBody = options.withBody ?? false;
  const maxBodyBytes = options.maxBodyBytes ?? GOOBERS_PARITY_CONTROL_BODY_MAX_BYTES;
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { if (withBody) ctx.req.resume(); return; }
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('goobers_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    let body: unknown;
    if (withBody) {
      try {
        const raw = (await readCappedBody(ctx.req, maxBodyBytes)).toString('utf8').trim();
        if (raw.length > 0) body = JSON.parse(raw);
      } catch (err) {
        // telemetry-exempt: never log raw Goobers paths or control payloads.
        if (err instanceof MobileUploadError && err.statusCode === 413) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'payload_too_large' }); return; }
        sendJson(ctx.res, 400, { error: 'invalid_body' });
        return;
      }
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    }
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    let committed = false;
    try {
      const reply = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () =>
        run(ctx, match, body, authorized),
      );
      if (reply.committed || (reply.status === 409 && (reply.body as { committed?: unknown } | null)?.committed === true)) {
        committed = true;
      }
      if (reply.status === 409 && (reply.body as { committed?: unknown } | null)?.committed === true) {
        sendJson(ctx.res, 409, reply.body);
        return;
      }
      if (!authorized()) {
        if (committed) { sendJson(ctx.res, 409, { error: 'goobers_write_outcome_unknown', committed: true }); return; }
        sendJson(ctx.res, 403, { error: 'authorization_revoked' });
        return;
      }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw host paths or Goobers state/stderr.
      if (!authorized()) {
        if (committed) { sendJson(ctx.res, 409, { error: 'goobers_write_outcome_unknown', committed: true }); return; }
        sendJson(ctx.res, 403, { error: 'authorization_revoked' });
        return;
      }
      appLog('core:annex', 'warn', 'Annex Goobers parity route failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

const handleGoobersStateRoute = goobersParityRoute(
  async (_ctx, _match, _body, authorized) => (await getAnnexGoobersParity()).getState(authorized),
  'goobers_state_failed',
);
const handleGoobersValidateRootRoute = goobersParityRoute(
  async (_ctx, _match, body, authorized) => (await getAnnexGoobersParity()).validateRoot(body, authorized),
  'goobers_validate_root_failed',
  { withBody: true, maxBodyBytes: GOOBERS_PARITY_VALIDATE_BODY_MAX_BYTES },
);
const handleGoobersListRunsRoute = goobersParityRoute(
  async (ctx, _match, _body, authorized) => (await getAnnexGoobersParity()).listRuns(new URL(ctx.url, 'http://localhost').searchParams, authorized),
  'goobers_list_runs_failed',
);
const handleGoobersConnectRoute = goobersParityRoute(
  async (_ctx, _match, body, authorized) => (await getAnnexGoobersParity()).connect(body, authorized),
  'goobers_connect_failed',
  { withBody: true, maxBodyBytes: GOOBERS_PARITY_CONTROL_BODY_MAX_BYTES },
);
const handleGoobersDisconnectRoute = goobersParityRoute(
  async (_ctx, _match, body, authorized) => (await getAnnexGoobersParity()).disconnect(body, authorized),
  'goobers_disconnect_failed',
  { withBody: true, maxBodyBytes: GOOBERS_PARITY_CONTROL_BODY_MAX_BYTES },
);
const handleGoobersDaemonStartRoute = goobersParityRoute(
  async (_ctx, _match, body, authorized) => (await getAnnexGoobersParity()).daemonStart(body, authorized),
  'goobers_daemon_start_failed',
  { withBody: true, maxBodyBytes: GOOBERS_PARITY_CONTROL_BODY_MAX_BYTES },
);
const handleGoobersDaemonStopRoute = goobersParityRoute(
  async (_ctx, _match, body, authorized) => (await getAnnexGoobersParity()).daemonStop(body, authorized),
  'goobers_daemon_stop_failed',
  { withBody: true, maxBodyBytes: GOOBERS_PARITY_CONTROL_BODY_MAX_BYTES },
);

function groupParityWriteRoute(
  run: (ctx: AnnexRouteContext, match: RegExpMatchArray, body: unknown, authorized: () => boolean) => Promise<GroupParityReply>,
  errorCode: string,
  maxBodyBytes = GROUP_PARITY_BODY_MAX_BYTES,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { ctx.req.resume(); return; }
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('group_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    let body: unknown;
    try {
      const raw = (await readCappedBody(ctx.req, maxBodyBytes)).toString('utf8').trim();
      if (raw.length > 0) body = JSON.parse(raw);
    } catch (err) {
      // telemetry-exempt: never log raw group write payloads.
      if (isBodyTooLarge(err)) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'payload_too_large' }); return; }
      sendJson(ctx.res, 400, { error: 'invalid_body' });
      return;
    }
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    let committed = false;
    try {
      const reply = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () =>
        run(ctx, match, body, authorized),
      );
      if (reply.committed || (reply.status === 409 && (reply.body as { committed?: unknown } | null)?.committed === true)) {
        committed = true;
      }
      if (reply.status === 409 && (reply.body as { committed?: unknown } | null)?.committed === true) {
        sendJson(ctx.res, 409, reply.body);
        return;
      }
      if (!authorized()) {
        if (committed) { sendJson(ctx.res, 409, { error: 'group_write_outcome_unknown', committed: true }); return; }
        sendJson(ctx.res, 403, { error: 'authorization_revoked' });
        return;
      }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch (err) {
      // telemetry-exempt: never log raw host paths or group content.
      if (!authorized()) {
        if (committed) { sendJson(ctx.res, 409, { error: 'group_write_outcome_unknown', committed: true }); return; }
        sendJson(ctx.res, 403, { error: 'authorization_revoked' });
        return;
      }
      appLog('core:annex', 'warn', 'Annex group parity write failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

const handleGroupParityDismissRefusalsRoute = groupParityWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexGroupParity()).dismissRefusals(match[1], body, authorized),
  'group_dismiss_refusals_failed',
);
const handleGroupParityRetentionSaveRoute = groupParityWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexGroupParity()).saveRetention(match[1], body, authorized),
  'group_retention_save_failed',
);
const handleGroupParityInjectMessageRoute = groupParityWriteRoute(
  async (_ctx, _match, body, authorized) => (await getAnnexGroupParity()).injectMessage(body, authorized),
  'group_inject_message_failed',
  GROUP_PARITY_INJECT_BODY_MAX_BYTES,
);
const handleGroupParityAutoJoinOfferRoute = groupParityWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexGroupParity()).answerAutoJoinOffer(match[1], body, authorized),
  'group_auto_join_offer_failed',
);
const handleGroupParityAddMemberRoute = groupParityWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexGroupParity()).addMember(match[1], body, authorized),
  'group_add_member_failed',
);
const handleGroupParityExcludeMemberRoute = groupParityWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexGroupParity()).excludeMember(match[1], body, authorized),
  'group_exclude_member_failed',
);
const handleGroupParityConfirmUnlinkedMembersRoute = groupParityWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexGroupParity()).confirmUnlinkedMembers(match[1], body, authorized),
  'group_confirm_unlinked_members_failed',
  GROUP_PARITY_MEMBERSHIP_BODY_MAX_BYTES,
);
const handleGroupParitySetAutomaticMembershipRoute = groupParityWriteRoute(
  async (_ctx, match, body, authorized) => (await getAnnexGroupParity()).setAutomaticMembership(match[1], body, authorized),
  'group_set_automatic_membership_failed',
);
const handleGroupParityCreateOnHostRoute = groupParityWriteRoute(
  async (_ctx, _match, body, authorized) => (await getAnnexGroupParity()).createOnHost(body, authorized),
  'group_create_on_host_failed',
  GROUP_PARITY_MEMBERSHIP_BODY_MAX_BYTES,
);

async function handleGroupProjectOwnGrantRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const authorized = () => {
    const currentPeer = findPairedPeer(principal.fingerprint);
    return !!server && server === tlsServer && generation === serverGeneration && pairing.current()
      && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
      && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
      && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
  };
  const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
    if (!authorized()) throw new Error('group_parity_authorization_revoked');
  });
  ctx.assertRecoveryCurrent = current;
  let body: unknown;
  try {
    const raw = (await readCappedBody(ctx.req, GROUP_PARITY_BODY_MAX_BYTES)).toString('utf8').trim();
    if (raw.length > 0) body = JSON.parse(raw);
  } catch (err) {
    // telemetry-exempt: never log raw group grant payloads.
    if (isBodyTooLarge(err)) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'payload_too_large' }); return; }
    sendJson(ctx.res, 400, { error: 'invalid_body' });
    return;
  }
  if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
  const peer = findPairedPeer(principal.fingerprint);
  if (!peer || !annexPeers.controlsThisMachine(peer)) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
  let committed = false;
  try {
    const reply = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, async () =>
      (await getAnnexGroupParity()).setOwnGrant(match[1], body, { label: 'user' }, authorized),
    );
    if (reply.committed || (reply.status === 409 && (reply.body as { committed?: unknown } | null)?.committed === true)) {
      committed = true;
    }
    if (reply.status === 409 && (reply.body as { committed?: unknown } | null)?.committed === true) {
      sendJson(ctx.res, 409, reply.body);
      return;
    }
    if (!authorized()) {
      if (committed) { sendJson(ctx.res, 409, { error: 'group_write_outcome_unknown', committed: true }); return; }
      sendJson(ctx.res, 403, { error: 'authorization_revoked' });
      return;
    }
    sendPrivateJson(ctx.res, reply.status, reply.body, current);
  } catch (err) {
    // telemetry-exempt: never log raw host paths or group content.
    if (!authorized()) {
      if (committed) { sendJson(ctx.res, 409, { error: 'group_write_outcome_unknown', committed: true }); return; }
      sendJson(ctx.res, 403, { error: 'authorization_revoked' });
      return;
    }
    appLog('core:annex', 'warn', 'Annex group own grant write failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'group_own_grant_failed' });
  }
}

async function handleGroupProjectGetRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.url.includes('/bulletin/')) return;
  const gpId = decodeURIComponent(match[1]);
  const project = await groupProjectRegistry.get(gpId);
  if (!project) {
    sendJson(ctx.res, 404, { error: 'group_project_not_found' });
    return;
  }
  let members: Array<{ agentId: string; agentName: string; status: string }> = [];
  try {
    const allBindings = bindingManager.getAllBindings();
    members = allBindings
      .filter(b => b.targetKind === 'group-project' && b.targetId === gpId)
      .map(b => ({
        agentId: b.agentId,
        agentName: b.agentName || b.agentId,
        status: isAgentRunning(b.agentId) ? 'connected' : 'sleeping',
      }));
  } catch { /* ignore */ }
  sendJson(ctx.res, 200, { ...project, members });
}

async function handleGroupProjectDigestRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const gpId = decodeURIComponent(match[1]);
  const project = await groupProjectRegistry.get(gpId);
  if (!project) {
    sendJson(ctx.res, 404, { error: 'group_project_not_found' });
    return;
  }
  const url = new URL(ctx.req.url || '/', 'http://localhost');
  let since: DigestSince | undefined;
  try {
    since = decodeDigestSince(url.searchParams.get('since'), url.searchParams.get(SINCE_CHANNELS_PARAM));
  } catch (err) {
    appLog('core:annex-server', 'warn', 'Rejected bulletin digest request with invalid since', {
      meta: { gpId, error: err instanceof Error ? err.message : String(err) },
    });
    sendJson(ctx.res, 400, { error: 'invalid_since' });
    return;
  }
  const digest = await groupProjectHost.readDigest(gpId, since);
  sendJson(ctx.res, 200, digest);
}

async function handleGroupProjectTopicRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const gpId = decodeURIComponent(match[1]);
  const topic = decodeURIComponent(match[2]);
  const project = await groupProjectRegistry.get(gpId);
  if (!project) {
    sendJson(ctx.res, 404, { error: 'group_project_not_found' });
    return;
  }
  const url = new URL(ctx.req.url || '/', 'http://localhost');
  const since = url.searchParams.get('since') || undefined;
  const limit = url.searchParams.get('limit') ? parseInt(url.searchParams.get('limit')!, 10) : undefined;
  const messages = await groupProjectHost.readTopic(gpId, topic, since, limit);
  sendJson(ctx.res, 200, messages);
}

async function handleGroupProjectAllMessagesRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const gpId = decodeURIComponent(match[1]);
  const project = await groupProjectRegistry.get(gpId);
  if (!project) {
    sendJson(ctx.res, 404, { error: 'group_project_not_found' });
    return;
  }
  const url = new URL(ctx.req.url || '/', 'http://localhost');
  const since = url.searchParams.get('since') || undefined;
  const limit = url.searchParams.get('limit') ? parseInt(url.searchParams.get('limit')!, 10) : undefined;
  const messages = await groupProjectHost.readAll(gpId, since, limit);
  sendJson(ctx.res, 200, messages);
}

async function handleGroupProjectPostMessageRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const gpId = decodeURIComponent(match[1]);
  const project = await groupProjectRegistry.get(gpId);
  if (!project) {
    sendJson(ctx.res, 404, { error: 'group_project_not_found' });
    return;
  }
  readJsonBody(ctx, async (body) => {
    const sender = body.sender as string;
    const topic = body.topic as string;
    const msgBody = body.body as string;
    if (!sender || !topic || !msgBody) {
      sendJson(ctx.res, 400, { error: 'sender, topic, and body are required' });
      return;
    }
    if (topic === 'system') {
      sendJson(ctx.res, 400, { error: 'system topic is reserved' });
      return;
    }
    try {
      // A phone or controller posts for the person (#3363's author).
      const message = await groupProjectHost.post(gpId, sender, topic, msgBody, { author: { label: 'user' } });
      if (!message.pending) annexEventBus.emitBulletinMessage(gpId, message);
      sendJson(ctx.res, 201, message);
    } catch (err) {
      sendJson(ctx.res, 400, { error: err instanceof Error ? err.message : 'post_failed' });
    }
  });
}



/** A desktop in this machine's Annex Network: not a phone, and not a session-only pairing (#3360). */
function isDesktopNetworkMember(fingerprint: string | undefined): boolean {
  if (!fingerprint || mobileSessionPeers.has(fingerprint) || !annexSettings.networkEnabled()) return false;
  const peer = annexPeers.getPeer(fingerprint);
  return peer?.role === 'member' && peer.kind === 'desktop';
}

/** MCP Actions inventory under an authenticated foreign reader, outside mutation replay. */
const notificationSettingsRead = createAnnexNotificationSettingsRead();
async function handleNotificationSettingsRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current()
      || !stillAuthorized(principal, authorizerDeps) || !ctx.reauthorize().ok || !reverseRequestLive(ctx.req)
      || ctx.req.aborted || ctx.res.destroyed || ctx.req.socket?.destroyed) throw new Error('notification_settings_authorization_revoked');
  });
  ctx.assertRecoveryCurrent = current;
  try {
    current(); const answer = notificationSettingsRead(current);
    ctx.assertRecoveryCurrent = combinePrivateReadAssertions(current, answer.assertRecoveryCurrent);
    sendPrivateJson(ctx.res, 200, answer.data, ctx.assertRecoveryCurrent);
  } catch {
    // telemetry-exempt: no saved preference, file path or native error enters refusal/replay diagnostics.
    sendPrivateJson(ctx.res, 403, { error: 'notification_settings_unavailable' }, current);
  }
}
const managedLibraryRead = createAnnexManagedLibraryRead();
async function handleManagedLibraryRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current()
      || !stillAuthorized(principal, authorizerDeps) || !ctx.reauthorize().ok || !reverseRequestLive(ctx.req)
      || ctx.req.aborted || ctx.res.destroyed || ctx.req.socket?.destroyed) throw new Error('managed_library_authorization_revoked');
  });
  ctx.assertRecoveryCurrent = current;
  const params = new URL(ctx.url, 'https://localhost').searchParams;
  if ([...params.keys()].some(k => !['kind', 'offset', 'selection'].includes(k) || params.getAll(k).length !== 1)
    || params.has('offset') && !/^(0|[1-9][0-9]{0,3})$/.test(params.get('offset')!)) {
    sendPrivateJson(ctx.res, 400, { error: 'managed_library_invalid' }, current); return;
  }
  const query = { kind: params.get('kind'), ...(params.has('offset') && { offset: Number(params.get('offset')) }), ...(params.has('selection') && { selection: params.get('selection') }) };
  try {
    current(); const answer = managedLibraryRead(query, current);
    ctx.assertRecoveryCurrent = combinePrivateReadAssertions(current, answer.assertRecoveryCurrent);
    sendPrivateJson(ctx.res, 200, answer.data, ctx.assertRecoveryCurrent);
  } catch {
    // telemetry-exempt: no native path, metadata or error is exposed on refusal.
    sendPrivateJson(ctx.res, 403, { error: 'managed_library_unavailable' }, current);
  }
}
const agentAppDefaultsRead = createAnnexAgentAppDefaultsRead();
async function handleAgentAppDefaultsRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current()
      || !stillAuthorized(principal, authorizerDeps) || !ctx.reauthorize().ok || !reverseRequestLive(ctx.req)
      || ctx.req.aborted || ctx.res.destroyed || ctx.req.socket?.destroyed) throw new Error('agent_app_defaults_authorization_revoked');
  });
  ctx.assertRecoveryCurrent = current;
  try {
    current(); const answer = agentAppDefaultsRead(current);
    ctx.assertRecoveryCurrent = combinePrivateReadAssertions(current, answer.assertRecoveryCurrent);
    sendPrivateJson(ctx.res, 200, answer.data, ctx.assertRecoveryCurrent);
  } catch {
    // telemetry-exempt: no native path, settings or raw error is exposed on refusal.
    sendPrivateJson(ctx.res, 403, { error: 'agent_app_defaults_unavailable' }, current);
  }
}
const otherAppPreferencesRead = createAnnexOtherAppPreferencesRead();
async function handleOtherAppPreferencesRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current()
      || !stillAuthorized(principal, authorizerDeps) || !ctx.reauthorize().ok || !reverseRequestLive(ctx.req)
      || ctx.req.aborted || ctx.res.destroyed || ctx.req.socket?.destroyed) throw new Error('other_app_preferences_authorization_revoked');
  });
  ctx.assertRecoveryCurrent = current;
  try {
    current(); const answer = otherAppPreferencesRead(current);
    ctx.assertRecoveryCurrent = combinePrivateReadAssertions(current, answer.assertRecoveryCurrent);
    sendPrivateJson(ctx.res, 200, answer.data, ctx.assertRecoveryCurrent);
  } catch {
    // telemetry-exempt: no path, command text, preference or raw error enters refusal/replay diagnostics.
    sendPrivateJson(ctx.res, 403, { error: 'other_app_preferences_unavailable' }, current);
  }
}
async function handleAgentActionsCatalogRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  const machine = agentCallPeer(ctx);
  if (!machine) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
  const originalPublication = ctx.assertRecoveryCurrent;
  const server = tlsServer, generation = serverGeneration, principal = { ...ctx.principal };
  const pairing = humanPairings.capture(principal.fingerprint), publication = agentCalls.captureControllerPublication(machine);
  const operationCurrent = () => {
    if (!server || tlsServer !== server || serverGeneration !== generation || !pairing.current() || !publication.current()
      || !stillAuthorized(principal, authorizerDeps) || !ctx.reauthorize().ok || agentCallPeer(ctx) !== machine) throw new Error('actions_read_retired');
  };
  const current = () => {
    originalPublication?.(); operationCurrent();
    if (ctx.req.aborted || ctx.res.destroyed || ctx.req.socket?.destroyed || !reverseRequestLive(ctx.req)) throw new Error('actions_request_retired');
  };
  ctx.assertRecoveryCurrent = current;
  const params = new URL(ctx.url, 'https://localhost').searchParams, fields = ['callerId', 'sender', 'receiver'];
  const hasFollowUp = params.has('operationId') || params.has('requestId');
  if (hasFollowUp) fields.push('operationId', 'requestId');
  if (params.size !== fields.length || fields.some(key => params.getAll(key).length !== 1)) { sendJson(ctx.res, 400, { error: 'invalid_read' }); return; }
  try {
    current();
    const read = await agentCalls.receiveActionsCatalog(machine, { callerId: params.get('callerId'), epoch: { sender: params.get('sender'), receiver: params.get('receiver') },
      ...(hasFollowUp && { followUp: { operationId: params.get('operationId'), requestId: params.get('requestId') } }) }, current, operationCurrent);
    ctx.assertRecoveryCurrent = () => { current(); if ('result' in read) read.assertCurrent(); };
    current(); if ('result' in read) read.assertCurrent();
    const body = JSON.stringify('result' in read ? { result: read.result } : { error: read.error, message: read.message });
    if (Buffer.byteLength(body) > agentCalls.AGENT_CALL_MAX_BYTES) { sendJson(ctx.res, 503, { error: 'read_too_large' }); return; }
    current(); if ('result' in read) read.assertCurrent();
    sendPrivateJson(ctx.res, 'result' in read ? 200 : read.status, 'result' in read ? { result: read.result } : { error: read.error, message: read.message }, ctx.assertRecoveryCurrent);
  } catch {
    // telemetry-exempt: retirement emits no private catalog or native error.
    sendJson(ctx.res, 403, { error: 'authorization_revoked' });
  }
}

/** A controller's read-only tool on this computer's Dispatcher (#4011), outside mutation replay. */
async function handleDispatcherReadRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  const machine = agentCallPeer(ctx);
  if (!machine) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
  const originalPublication = ctx.assertRecoveryCurrent;
  const server = tlsServer, generation = serverGeneration, principal = { ...ctx.principal };
  const pairing = humanPairings.capture(principal.fingerprint), publication = agentCalls.captureControllerPublication(machine);
  const operationCurrent = () => {
    if (!server || tlsServer !== server || serverGeneration !== generation || !pairing.current() || !publication.current()
      || !stillAuthorized(principal, authorizerDeps) || !ctx.reauthorize().ok || agentCallPeer(ctx) !== machine) throw new Error('dispatcher_read_retired');
  };
  const current = () => {
    originalPublication?.(); operationCurrent();
    if (ctx.req.aborted || ctx.res.destroyed || ctx.req.socket?.destroyed || !reverseRequestLive(ctx.req)) throw new Error('dispatcher_read_request_retired');
  };
  ctx.assertRecoveryCurrent = current;
  const params = new URL(ctx.url, 'https://localhost').searchParams, fields = ['callerId', 'targetId', 'tool', 'args', 'sender', 'receiver'];
  if (params.size !== fields.length || fields.some(key => params.getAll(key).length !== 1)) { sendJson(ctx.res, 400, { error: 'invalid_read' }); return; }
  const rawArgs = params.get('args')!;
  let args: unknown;
  try { args = Buffer.byteLength(rawArgs, 'utf8') <= agentCalls.DISPATCHER_READ_ARGS_MAX_BYTES ? JSON.parse(rawArgs) : undefined; }
  catch { /* telemetry-exempt: malformed arguments are refused below without echoing them. */ args = undefined; }
  if (args === undefined) { sendJson(ctx.res, 400, { error: 'invalid_read' }); return; }
  try {
    current();
    const read = await agentCalls.receiveDispatcherRead(machine, { callerId: params.get('callerId'), targetId: params.get('targetId'), tool: params.get('tool'), args,
      epoch: { sender: params.get('sender'), receiver: params.get('receiver') } }, current, operationCurrent);
    ctx.assertRecoveryCurrent = () => { current(); if ('result' in read) read.assertCurrent(); };
    current(); if ('result' in read) read.assertCurrent();
    const body = JSON.stringify('result' in read ? { result: read.result } : { error: read.error, message: read.message });
    if (Buffer.byteLength(body) > agentCalls.AGENT_CALL_MAX_BYTES) { sendJson(ctx.res, 503, { error: 'read_too_large' }); return; }
    current(); if ('result' in read) read.assertCurrent();
    sendPrivateJson(ctx.res, 'result' in read ? 200 : read.status, 'result' in read ? { result: read.result } : { error: read.error, message: read.message }, ctx.assertRecoveryCurrent);
  } catch {
    // telemetry-exempt: retirement emits no private result or native error.
    sendJson(ctx.res, 403, { error: 'authorization_revoked' });
  }
}

/** Human role changes on this desktop only. Network desktops retain their existing gate;
 * a directly paired phone uses its original human pairing, never an agent or peer-selected host.
 */
async function handleGroupProjectRolesRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const peer = findPairedPeer(principal.fingerprint);
  const phone = peer?.kind === 'phone' && principal.via === 'direct';
  const current = () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current()
      || !stillAuthorized(principal, authorizerDeps) || !ctx.reauthorize().ok || !reverseRequestLive(ctx.req)
      || !(phone ? findPairedPeer(principal.fingerprint)?.kind === 'phone' : isDesktopNetworkMember(principal.fingerprint))) throw new HumanGroupRolesError('group_roles_authorization_revoked');
  };
  const owner = JSON.stringify([principal.fingerprint, principal.pin, principal.role, pairing.key, generation]);
  ctx.assertRecoveryCurrent = current;
  const id = decodeURIComponent(match[1]);
  try {
    current(); let data: unknown;
    if (ctx.method === 'GET') data = match[2] ? humanGroupRoles.outcome(owner, id, decodeURIComponent(match[2]), current) : await humanGroupRoles.read(owner, id, current);
    else {
      let raw: unknown;
      try { raw = JSON.parse((await readCappedBody(ctx.req, HUMAN_GROUP_ROLES_LIMITS.bodyBytes)).toString('utf8')); }
      catch (error) { current(); sendJson(ctx.res, isBodyTooLarge(error) ? 413 : 400, { error: 'group_roles_invalid' }); return; }
      current();
      if (!isHumanGroupRoleChange(raw) || raw.groupProjectId !== id) throw new HumanGroupRolesError('group_roles_invalid');
      data = await withSettingsSurface(controllerSurface(peer!), principal.fingerprint, () => humanGroupRoles.submit(owner, raw, current, ctx.trackOperation));
    }
    current();
    sendPrivateJson(ctx.res, ctx.method === 'POST' ? 202 : 200, data, current);
  } catch (error) {
    let code = error instanceof HumanGroupRolesError ? error.code : 'group_roles_unavailable';
    try { current(); } catch { code = 'group_roles_authorization_revoked'; }
    sendJson(ctx.res, code === 'group_roles_authorization_revoked' ? 403 : code === 'group_roles_invalid' ? 400
      : code === 'group_roles_outcome_unknown' || code === 'group_roles_target_unavailable' ? 404 : code === 'group_roles_busy' ? 429 : 409, { error: code });
  }
}

/** Restart release uses the accepted device's pin and pairing, not a live request or socket. */
function captureRestartSender(principal: AnnexPrincipal): () => void {
  const original = { ...principal };
  const pairing = humanPairings.capture(original.fingerprint);
  return () => {
    if (!pairing.key || !pairing.current() || !stillAuthorized(original, authorizerDeps)) throw new MobileControlError('authorization_revoked', 403);
  };
}

async function handleGroupProjectInjectRoute(ctx: AnnexRouteContext): Promise<void> {
  if (ctx.requireMtls()) return;
  const stillAllowed = captureRestartSender(ctx.principal);
  readJsonBody(ctx, async (body) => {
    const agentId = body.agentId as string;
    const message = body.message as string;
    if (!agentId || !message) {
      sendJson(ctx.res, 400, { error: 'agentId and message are required' });
      return;
    }
    const reg = agentRegistry.get(agentId);
    if (!reg) {
      sendJson(ctx.res, 404, { error: 'agent_not_found' });
      return;
    }
    try {
      const runtime = getAgentRuntime(agentId);
      if (runtime?.kind === 'pty') {
        const timing = getProvider(reg.orchestrator)?.getPasteSubmitTiming() ?? { initialDelayMs: 350, retryDelayMs: 300, finalCheckDelayMs: 250, chunkSize: 512, chunkDelayMs: 30 };
        await injectPtyText(agentId, message, timing);
      } else if (runtime) {
        await deliverWithRuntime(runtime, message, {
          asleep: 'refuse', busy: 'send', options: { source: 'annex', stillAllowed },
        }, () => new Error(`Chat session for ${agentId} is not running`));
      }
      sendJson(ctx.res, 200, { ok: true });
    } catch (err) {
      sendJson(ctx.res, 500, { error: err instanceof Error ? err.message : 'inject_failed' });
    }
  });
}

async function handleGroupProjectDeleteMessageRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const gpId = decodeURIComponent(match[1]);
  const topic = decodeURIComponent(match[2]);
  const msgId = decodeURIComponent(match[3]);
  try {
    const deleted = await groupProjectHost.deleteMessage(gpId, topic, msgId, { author: { label: 'user' } });
    sendJson(ctx.res, 200, { deleted });
  } catch (err) {
    sendJson(ctx.res, 500, { error: err instanceof Error ? err.message : 'delete_failed' });
  }
}

async function handleGroupProjectDeleteTopicRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const gpId = decodeURIComponent(match[1]);
  const topic = decodeURIComponent(match[2]);
  try {
    const deleted = await groupProjectHost.deleteTopic(gpId, topic, { author: { label: 'user' } });
    sendJson(ctx.res, 200, { deleted });
  } catch (err) {
    sendJson(ctx.res, 500, { error: err instanceof Error ? err.message : 'delete_failed' });
  }
}

async function handleAgentIconRoute(ctx: AnnexRouteContext): Promise<void> {
  const handled = await handleIconRequest(ctx.req, ctx.res, ctx.req.url || '/');
  if (handled) return;
  sendJson(ctx.res, 404, { error: 'icon_not_found' });
}

async function handleProjectIconRoute(ctx: AnnexRouteContext): Promise<void> {
  const handled = await handleIconRequest(ctx.req, ctx.res, ctx.req.url || '/');
  if (handled) return;
  sendJson(ctx.res, 404, { error: 'icon_not_found' });
}

/** What a snapshot left out for size: one project's canvases, or the app's. Sent one at a time, so each stays small. */
async function handleMobileCanvasRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (!match[1]) {
    sendJson(ctx.res, 200, { state: await readCanvasState() });
    return;
  }
  const projectId = decodeURIComponent(match[1]);
  const project = (await projectStore.list()).find((p) => p.id === projectId);
  if (!project) {
    sendJson(ctx.res, 404, { error: 'project_not_found' });
    return;
  }
  sendJson(ctx.res, 200, { projectId, state: await readCanvasState(project.path) });
}

// ---------------------------------------------------------------------------
// Annex Network for phones (#3062). Contract: docs/annex-network-phone.md.
// ---------------------------------------------------------------------------

const NETWORK_CAPABILITY = {
  version: 1,
  path: '/api/v1/mobile/network',
  membersPath: '/api/v1/mobile/network/members',
  event: 'network:changed',
  pairField: 'network',
} as const;

/** A machine in the network as a phone sees it. */
interface PhoneNetworkMember {
  fingerprint: string;
  /** Base64 Ed25519 public key; its hash is the fingerprint. */
  publicKey: string;
  name: string;
  icon: string;
  color: string;
  kind: 'desktop' | 'phone';
  /** Where to reach it (desktops). The pinned certificate decides whether an address is it. */
  hosts: string[];
  port?: number;
  /** SHA-256 of its TLS certificate, colon-separated: pin it. */
  certFingerprint: string;
  /** Its certificate (PEM), so it can be vouched for to another member. Desktops only. */
  certPem?: string;
  /** Connected to this desktop now (this desktop itself is always online). */
  online: boolean;
  /** The pairing that put it in the network (#3107); a removal names the pairing it ends. */
  pairingId?: string;
  /** This is the desktop answering. */
  self?: true;
  joinedAt: string;
  client?: AnnexClientInfo;
}

function isPhoneMember(fingerprint: string | undefined): boolean {
  const peer = fingerprint ? findPairedPeer(fingerprint) : undefined;
  return peer?.role === 'member' && peer.kind === 'phone';
}

/**
 * The network as `principal` may see it. A phone that isn't a member (paired
 * one-to-one, or Annex Network off) sees only this desktop, with `joined: false`.
 */
function networkForPhone(principal: string | undefined): { version: 1; joined: boolean; members: PhoneNetworkMember[]; removals: Array<{ fingerprint: string; removedAt: string; pairingId?: string; joinedAt?: string }> } {
  const joined = annexSettings.networkEnabled() && isPhoneMember(principal);
  // Given who it's for, the view of a device that isn't a member is just this machine.
  const view = membership.currentView(joined ? undefined : principal ?? '');
  const selfFp = annexIdentity.getIdentity()?.fingerprint.toLowerCase();
  const connected = new Set([...connectedPeerFingerprints(), ...networkChannel.connectedMembers()].map((f) => f.toLowerCase()));
  const members = view.members.map((m): PhoneNetworkMember => {
    const self = m.fingerprint.toLowerCase() === selfFp;
    const memberPeer = findPairedPeer(m.fingerprint);
    const client = self ? localAnnexClientInfo() : memberPeer ? annexPeers.readClientInfo(memberPeer) ?? parseAnnexClientInfo(mobileSessionPeers.get(m.fingerprint)?.client) : null;
    return {
      fingerprint: m.fingerprint, publicKey: m.publicKey, name: m.name, icon: m.icon, color: m.color, kind: m.kind,
      hosts: m.kind === 'desktop' ? m.hosts : [], ...(m.kind === 'desktop' && m.port && { port: m.port }),
      certFingerprint: m.certFingerprint,
      ...(m.kind === 'desktop' && m.certPem && { certPem: m.certPem }),
      online: self || connected.has(m.fingerprint.toLowerCase()),
      ...(client && { client }),
      ...(self && { self: true as const }),
      joinedAt: m.joinedAt,
      ...(m.pairingId && { pairingId: m.pairingId }),
    };
  });
  return { version: 1, joined, members, removals: joined ? view.removals : [] };
}

async function handleMobileNetworkRoute(ctx: AnnexRouteContext): Promise<void> {
  if (!ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
  sendJson(ctx.res, 200, networkForPhone(ctx.mobilePrincipal));
}

/**
 * A member phone vouches for devices: the network's members, to a desktop it
 * just paired; or that desktop, to a member. Same checks as a member's word.
 */
async function handleMobileNetworkMembersRoute(ctx: AnnexRouteContext): Promise<void> {
  if (!ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
  let raw: string;
  try { raw = (await readCappedBody(ctx.req, NETWORK_MESSAGE_MAX_BYTES)).toString(); } catch (err) {
    if (isBodyTooLarge(err)) { refuseOversizedBody(ctx.req, ctx.res); return; }
    sendJson(ctx.res, 400, { error: 'invalid_json' }); return;
  }
  // Checked once the body is here: the phone may have been removed meanwhile.
  if (!annexSettings.networkEnabled() || !isPhoneMember(ctx.mobilePrincipal)) { sendJson(ctx.res, 403, { error: 'not_a_member', message: "This phone isn't in this computer's Annex Network. Pair it again with Annex Network on." }); return; }
  let members: unknown;
  try { members = (JSON.parse(raw) as { members?: unknown }).members; } catch { sendJson(ctx.res, 400, { error: 'invalid_json' }); return; }
  // Members as GET /api/v1/mobile/network lists them are taken as they are: what this desktop says
  // about its own connections (`online`, `self`, `client`) isn't part of the record.
  if (Array.isArray(members)) {
    members = members.map(phoneMemberRecord);
  }
  const parsed = parseNetworkMessage(JSON.stringify({ v: NETWORK_PROTOCOL_VERSION, type: 'members', members, removals: [] }));
  if ('reason' in parsed || parsed.message.type !== 'members') { sendJson(ctx.res, 400, { error: 'invalid_members' }); return; }
  sendJson(ctx.res, 200, membership.vouchFromPhone(ctx.mobilePrincipal, parsed.message.members));
}

/**
 * Another computer's agents calling this one's, and the connections between
 * them (#3064): only a computer in this machine's network (D238), never a phone
 * or a one-to-one pairing.
 */
function agentCallPeer(ctx: AnnexRouteContext): string | null {
  const fp = ctx.mobilePrincipal;
  if (!fp || mobileSessionPeers.has(fp)) return null;
  return agentCalls.isNetworkComputer(fp) ? fp : null;
}

async function readAgentCallBody(ctx: AnnexRouteContext): Promise<unknown | undefined> {
  let raw: string;
  try { raw = (await readCappedBody(ctx.req, agentCalls.AGENT_CALL_MAX_BYTES)).toString(); } catch (err) {
    if (isBodyTooLarge(err)) { refuseOversizedBody(ctx.req, ctx.res); return undefined; }
    sendJson(ctx.res, 400, { error: 'invalid_json' }); return undefined;
  }
  try { return JSON.parse(raw); } catch { sendJson(ctx.res, 400, { error: 'invalid_json' }); return undefined; }
}

/** Original host/effective pairing/publication authority, independent of a completed response. */
function captureProjectCatalogTransport(principal: AnnexPrincipal, machine: string): () => void {
  const server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(principal.fingerprint);
  const publication = agentCalls.captureControllerPublication(machine);
  return () => {
    if (!server || tlsServer !== server || serverGeneration !== generation || !pairing.current()
      || !stillAuthorized(principal, authorizerDeps) || !agentCalls.isNetworkComputer(machine) || !publication.current()) throw new Error('project_read_authorization_changed');
  };
}

/** Foreign MCP catalog reads use GET so cancellation cannot create a mutation replay receipt. */
async function handleAgentProjectCatalogRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  ctx.req.resume();
  if (ctx.requireMtls()) return;
  const machine = agentCallPeer(ctx);
  if (!machine) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
  const operationCurrent = captureProjectCatalogTransport({ ...ctx.principal }, machine);
  const current = () => {
    operationCurrent();
    if (ctx.req.aborted || ctx.res.destroyed || ctx.req.socket?.destroyed || !reverseRequestLive(ctx.req)
      || !ctx.reauthorize().ok || agentCallPeer(ctx) !== machine) throw new Error('project_read_authorization_changed');
  };
  const params = new URL(ctx.url, 'https://localhost').searchParams;
  const fields = ['callerId', 'sender', 'receiver'];
  const followUp = params.has('operationId') || params.has('requestId');
  const allowed = [...fields, ...(followUp ? ['operationId', 'requestId'] : [])];
  if (params.size !== allowed.length || allowed.some(key => params.getAll(key).length !== 1)) { sendJson(ctx.res, 400, { error: 'invalid_read' }); return; }
  const query = { callerId: params.get('callerId'), epoch: { sender: params.get('sender'), receiver: params.get('receiver') },
    ...(followUp && { followUp: { operationId: params.get('operationId'), requestId: params.get('requestId') } }) };
  try {
    current();
    const read = await agentCalls.receiveProjectCatalog(machine, query, current, operationCurrent);
    current();
    if ('result' in read) read.assertCurrent();
    const encoded = JSON.stringify('result' in read ? { result: read.result } : { error: read.error, message: read.message });
    // There is no async gap between final policy/catalog/request authority and publication.
    current();
    if ('result' in read) read.assertCurrent();
    if (Buffer.byteLength(encoded) > agentCalls.AGENT_CALL_MAX_BYTES) { sendJson(ctx.res, 503, { error: 'read_too_large' }); return; }
    ctx.res.writeHead('result' in read ? 200 : read.status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encoded) });
    ctx.res.end(encoded);
  } catch {
    // telemetry-exempt: cancellation or retired authority exposes no partial catalog/native data.
    if (!ctx.res.destroyed && !ctx.res.writableEnded) sendJson(ctx.res, 403, { error: 'authorization_revoked' });
  }
}

async function handleNetworkAgentReceiptRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  const machine = agentCallPeer(ctx);
  if (!machine) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
  const params = new URL(ctx.url, 'https://localhost').searchParams;
  const fields = ['callId', 'callerId', 'targetId', 'sender', 'receiver', 'payloadHash'];
  if (params.size !== fields.length || fields.some((key) => params.getAll(key).length !== 1)) {
    sendJson(ctx.res, 400, { error: 'invalid_receipt' }); return;
  }
  const query = { callId: params.get('callId'), callerId: params.get('callerId'), targetId: params.get('targetId'),
    epoch: { sender: params.get('sender'), receiver: params.get('receiver') }, payloadHash: params.get('payloadHash') };
  const principal = { ...ctx.principal }, pairing = humanPairings.capture(machine), server = tlsServer, generation = serverGeneration, prior = ctx.assertRecoveryCurrent;
  const current = () => {
    prior?.();
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current() || !stillAuthorized(principal, authorizerDeps)
      || agentCallPeer(ctx) !== machine || !reverseRequestLive(ctx.req) || ctx.req.aborted || ctx.req.socket?.destroyed || ctx.res.destroyed) throw new Error('delivery_receipt_request_retired');
  };
  ctx.assertRecoveryCurrent = current;
  try {
    current();
    const read = () => agentCalls.receiveDirectCallReceipt(machine, query) ?? agentCalls.heldMessageStatusForPeer(machine, query);
    const receipt = read();
    if (!receipt) { sendPrivateJson(ctx.res, 404, { error: 'receipt_unknown' }, current); return; }
    const publication = () => { current(); if (!read()) throw new Error('delivery_receipt_authority_retired'); };
    ctx.assertRecoveryCurrent = publication;
    sendPrivateJson(ctx.res, 200, receipt, publication);
  } catch (error) {
    if (!(error instanceof agentCalls.DirectCallReceiptStoreError)) throw error;
    sendJson(ctx.res, 503, { error: error.code });
  }
}

const agentCallRoutePattern = /^\/api\/v1\/network\/agent-call$/;

async function handleNetworkAgentCallRoute(ctx: AnnexRouteContext): Promise<void> {
  const machine = agentCallPeer(ctx);
  if (!machine) { ctx.req.resume(); sendJson(ctx.res, 403, { error: 'not_a_computer', message: 'Only a computer in this Annex Network can call agents here.' }); return; }
  const principal = { ...ctx.principal }, pairing = humanPairings.capture(machine), server = tlsServer, generation = serverGeneration;
  const assertOperation = () => {
    if (!server || tlsServer !== server || serverGeneration !== generation || !pairing.current()
      || !stillAuthorized(principal, authorizerDeps) || agentCallPeer(ctx) !== machine) throw new Error('group_call_authorization_retired');
  };
  const assertRequest = () => {
    assertOperation();
    if (ctx.req.aborted || ctx.req.socket?.destroyed || ctx.res.destroyed || principal.via === 'reverse' && !reverseRequestLive(ctx.req)) throw new Error('group_call_request_retired');
  };
  const priorPublication = ctx.assertRecoveryCurrent;
  ctx.assertRecoveryCurrent = combinePrivateReadAssertions(priorPublication, assertRequest);
  const body = await readAgentCallBody(ctx);
  if (body === undefined) return;
  // Checked again once the body is here: the peer may have been removed meanwhile.
  if (ctx.requireMtls()) return;
  const protectedEnvelope = agentCalls.guardedGroupAgentCallEnvelope(JSON.stringify(body));
  if (!protectedEnvelope) ctx.assertRecoveryCurrent = priorPublication;
  const group = !!body && typeof body === 'object' && ('group' in body || 'heldMessage' in body || 'tool' in body && body.tool === 'wake_agent');
  if (group) {
    try { assertRequest(); } catch { sendJson(ctx.res, 403, { error: 'authorization_revoked', message: 'The original group call authorization changed.' }); return; }
  }
  const outcome = group ? await agentCalls.receiveAgentCall(machine, body, undefined, { key: pairing.key ?? '', assertOperation, assertRequest, bindPublication: current => { ctx.assertRecoveryCurrent = combinePrivateReadAssertions(priorPublication, assertRequest, current); } })
    : await agentCalls.receiveAgentCall(machine, body);
  if (group) {
    try { assertRequest(); } catch { sendJson(ctx.res, 403, { error: 'authorization_revoked', message: 'The group outcome is not confirmed under this request.' }); return; }
  }
  if (protectedEnvelope) {
    const payload = 'result' in outcome ? outcome : { error: outcome.error, message: outcome.message, ...(outcome.delivery && { delivery: outcome.delivery }) };
    sendPrivateJson(ctx.res, 'result' in outcome ? 200 : outcome.status, payload, ctx.assertRecoveryCurrent!);
  } else if ('result' in outcome) sendJson(ctx.res, 200, outcome);
  else sendJson(ctx.res, outcome.status, { error: outcome.error, message: outcome.message, ...(outcome.delivery && { delivery: outcome.delivery }) });
}

/** A replicated set member desktops sync over the routes below (replica-network.ts). */
interface NetworkReplicaRoute {
  capabilities(): Record<string, unknown>;
  validateCapabilities?(body: unknown): void;
  captureCurrent?(machine: string): () => boolean;
  receive(machine: string, body: unknown, current: () => boolean): Promise<Record<string, unknown>>;
  refused: string;
  logRefused: string;
  paused?: string;
  allowWhenDirectionsPaused?: boolean;
}
const PROJECT_LINKS_ROUTE: NetworkReplicaRoute = {
  capabilities: () => projectLinksCapabilities(), receive: (machine, body, current) => receiveProjectLinks(machine, body, current),
  refused: 'project_links_refused', logRefused: 'Project link request refused',
};
const LINKED_PROJECT_STATE_ROUTE: NetworkReplicaRoute = {
  capabilities: () => linkedProjectStateCapabilities(), receive: (machine, body, current) => receiveLinkedProjectState(machine, body, current),
  refused: 'linked_project_state_refused', logRefused: 'Linked project state request refused',
};
const FEDERATION_CONTROLLER_ROUTE: NetworkReplicaRoute = {
  capabilities: federationControllerCapabilities, validateCapabilities: validateFederationControllerCapabilities,
  captureCurrent: captureFederationControllerReplicaCurrent,
  receive: (machine, body, current) => receiveFederationController(machine, body, current),
  refused: 'federation_controller_refused', logRefused: 'Federation controller request refused',
  allowWhenDirectionsPaused: true,
};

const CONNECTION_DIRECTIONS_ROUTE: NetworkReplicaRoute = {
  capabilities: connectionDirectionsCapabilities, validateCapabilities: validateConnectionDirectionsCapabilities,
  captureCurrent: (machine) => agentCalls.captureConnectionDirectionsReplicaCurrent(machine),
  receive: (machine, body, current) => agentCalls.receiveConnectionDirectionsReplica(machine, body, current),
  refused: 'connection_directions_refused', logRefused: 'Connection direction request refused',
  paused: CONNECTION_DIRECTIONS_PAUSED,
};

/** Same pinned-member REST shape as delivery negotiation; no /network socket extension. */
async function handleReplicaNetworkRoute(ctx: AnnexRouteContext, replica: NetworkReplicaRoute, capabilities: boolean): Promise<void> {
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const machine = agentCallPeer(ctx);
  if (!machine) { ctx.req.resume(); sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
  const enabled = () => replica.allowWhenDirectionsPaused === true || annexSettings.networkEnabled();
  if (!enabled()) {
    ctx.req.resume(); sendJson(ctx.res, 403, { error: replica.paused ?? 'not_a_computer' }); return;
  }
  if (capabilities && !replica.validateCapabilities) { ctx.req.resume(); sendJson(ctx.res, 200, replica.capabilities()); return; }
  const replicaCurrent = replica.captureCurrent?.(machine);
  const pin = annexPeers.getPeer(machine);
  const pairing = JSON.stringify([pin?.tlsCertificateFingerprint, pin?.pairingId]);
  const samePeer = () => agentCallPeer(ctx) === machine
    && JSON.stringify([annexPeers.getPeer(machine)?.tlsCertificateFingerprint, annexPeers.getPeer(machine)?.pairingId]) === pairing;
  const current = () => (!replicaCurrent || replicaCurrent()) && samePeer() && enabled();
  const paused = () => replica.paused && samePeer() && !enabled() ? replica.paused : undefined;
  const body = await readAgentCallBody(ctx);
  if (body === undefined || ctx.requireMtls()) return;
  if (!current()) { sendJson(ctx.res, 403, { error: paused() ?? 'not_a_computer' }); return; }
  try {
    if (capabilities) { replica.validateCapabilities?.(body); sendJson(ctx.res, 200, replica.capabilities()); }
    else {
      const result = await replica.receive(machine, body, current);
      if (!current()) { sendJson(ctx.res, 403, { error: paused() ?? 'not_a_computer' }); return; }
      sendJson(ctx.res, 200, result);
    }
  }
  catch (error) { // telemetry-exempt: do not return project identifiers or storage diagnostics
    appLog('core:annex', 'warn', replica.logRefused, { meta: { error: error instanceof Error ? error.message : String(error) } });
    const pausedError = paused();
    sendJson(ctx.res, pausedError ? 403 : current() ? 400 : 403, { error: pausedError ?? replica.refused });
  }
}

async function handleNetworkAgentDeliveryCapabilitiesRoute(ctx: AnnexRouteContext): Promise<void> {
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const machine = agentCallPeer(ctx);
  ctx.req.resume();
  if (!machine) { sendJson(ctx.res, 403, { error: 'not_a_computer', message: 'Only a computer in this Annex Network can negotiate delivery here.' }); return; }
  try { sendJson(ctx.res, 200, agentCalls.agentDeliveryCapabilities()); }
  catch (err) {
    tel.exception(Object.assign(new Error('annex_delivery_capabilities_unavailable'), { stack: undefined }), { origin: 'main', handled: true });
    appLog('core:annex', 'warn', 'Durable delivery capabilities are unavailable', { meta: { error: err instanceof Error ? err.message : String(err) } });
    sendJson(ctx.res, 503, { error: 'delivery_store_unavailable' });
  }
}

async function handleHeldMessageRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { if (ctx.method === 'POST') ctx.req.resume(); return; }
  const machine = agentCallPeer(ctx);
  if (!machine) { if (ctx.method === 'POST') ctx.req.resume(); sendJson(ctx.res, 403, { error: 'held_message_unavailable' }); return; }
  const principal = { ...ctx.principal }, pairing = humanPairings.capture(machine), server = tlsServer, generation = serverGeneration, prior = ctx.assertRecoveryCurrent;
  const current = () => {
    prior?.();
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current() || !stillAuthorized(principal, authorizerDeps)
      || agentCallPeer(ctx) !== machine || !reverseRequestLive(ctx.req) || ctx.req.aborted || ctx.req.socket?.destroyed || ctx.res.destroyed) throw new Error('held_message_request_retired');
  };
  ctx.assertRecoveryCurrent = current;
  try {
    current();
    let raw: unknown;
    if (ctx.method === 'GET') {
      const params = new URL(ctx.url, 'https://localhost').searchParams, fields = ['callId', 'callerId', 'targetId', 'sender', 'receiver', 'payloadHash'];
      if (params.size !== fields.length || fields.some(field => params.getAll(field).length !== 1)) { sendJson(ctx.res, 400, { error: 'invalid_held_message' }); return; }
      raw = { callId: params.get('callId'), callerId: params.get('callerId'), targetId: params.get('targetId'), payloadHash: params.get('payloadHash'), epoch: { sender: params.get('sender'), receiver: params.get('receiver') } };
    } else raw = JSON.parse((await readCappedBody(ctx.req, 4096)).toString('utf8'));
    current(); const query = agentCalls.parseHeldMessageQuery(raw);
    if (!query) { sendJson(ctx.res, 400, { error: 'invalid_held_message' }); return; }
    if (ctx.method === 'GET') {
      let publication = current;
      const allowed = await agentCalls.checkHeldMessageForPeer(machine, query, current, check => { publication = combinePrivateReadAssertions(current, check); ctx.assertRecoveryCurrent = publication; }); current();
      sendPrivateJson(ctx.res, allowed ? 200 : 403, allowed ? { version: 1, allowed: true, callId: query.callId, payloadHash: query.payloadHash } : { error: 'held_message_unavailable' }, publication);
    } else {
      const state = await agentCalls.cancelHeldMessageFromPeer(machine, query, current); current();
      const delivery = agentCalls.heldMessageReceiptForPeer(machine, query);
      sendPrivateJson(ctx.res, 200, { version: 1, state, ...(delivery && { delivery }) }, current);
    }
  } catch {
    let authorized = false; try { current(); ctx.assertRecoveryCurrent?.(); authorized = true; } catch { /* telemetry-exempt: opaque authority refusal. */ }
    sendJson(ctx.res, authorized ? 503 : 403, { error: 'held_message_unavailable' });
  }
}

async function handleNetworkCapacityRoute(ctx: AnnexRouteContext): Promise<void> {
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const machine = agentCallPeer(ctx);
  if (!machine) { ctx.req.resume(); sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
  const body = await readAgentCallBody(ctx);
  if (body === undefined || ctx.requireMtls()) return;
  try {
    const capacity = await receiveCapacityProbe(machine, body);
    if (ctx.requireMtls()) return;
    if (agentCallPeer(ctx) !== machine) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
    sendJson(ctx.res, 200, capacity);
  }
  catch {
    // telemetry-exempt: bounded refusal without resource/OS/peer details
    sendJson(ctx.res, 503, { error: 'capacity_unavailable' });
  }
}

async function handleNetworkQuotaForecastRoute(ctx: AnnexRouteContext): Promise<void> {
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const machine = agentCallPeer(ctx);
  if (!machine) { ctx.req.resume(); sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
  const body = await readAgentCallBody(ctx);
  if (body === undefined || ctx.requireMtls()) return;
  try {
    const snapshot = await receiveQuotaForecastProbe(machine, body);
    if (ctx.requireMtls()) return;
    if (agentCallPeer(ctx) !== machine) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
    sendJson(ctx.res, 200, snapshot);
  } catch {
    // telemetry-exempt: bounded refusal without account/quota/peer details
    sendJson(ctx.res, 503, { error: 'quota_forecast_unavailable' });
  }
}

async function handleNetworkHandoffsRoute(ctx: AnnexRouteContext): Promise<void> {
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const machine = agentCallPeer(ctx);
  if (!machine) { ctx.req.resume(); sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
  const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
  const trust = () => {
    const peer = annexPeers.getPeer(principal.fingerprint);
    return peer && JSON.stringify([annexPeers.trustOf(peer), peer.kind]);
  };
  const originalTrust = trust();
  let retired = false;
  const currentRequest = principal.via === 'reverse' ? () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !reverseRequestLive(ctx.req)
      || !stillAuthorized(principal, authorizerDeps) || agentCallPeer(ctx) !== machine || trust() !== originalTrust) retired = true;
    return !retired;
  } : undefined;
  const body = await readAgentCallBody(ctx);
  if (body === undefined) return;
  if (!currentRequest) {
    if (ctx.requireMtls()) return;
    if (agentCallPeer(ctx) !== machine) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
  }
  try {
    const record = await receiveNetworkHandoff(machine, body, ...(currentRequest ? [currentRequest] as const : []));
    if (!currentRequest) {
      if (ctx.requireMtls()) return;
      if (agentCallPeer(ctx) !== machine) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
    }
    sendJson(ctx.res, 200, record);
  } catch { // telemetry-exempt: never return peer content, task text or storage diagnostics
    sendJson(ctx.res, 400, { error: 'handoff_refused' });
  }
}

/** Network group projects (#3363): catch-up, writes and change notices, between computers in the network only. */
async function handleGroupProjectNetworkRoute(ctx: AnnexRouteContext, kind: 'sync' | 'write' | 'changed' | 'create' | 'create-capabilities' | 'roster'): Promise<void> {
  const machine = agentCallPeer(ctx);
  if (!machine) { ctx.req.resume(); sendJson(ctx.res, 403, { error: 'not_a_computer', message: 'Only a computer in this Annex Network can reach group projects here.' }); return; }
  let authority: GroupWriteAuthority | undefined;
  if (kind === 'write') {
    if (ctx.requireMtls()) { ctx.req.resume(); return; }
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
    const pairing = humanPairings.capture(machine);
    const incarnation = groupProjectNetwork.groupWriteIncarnation();
    const identity = annexIdentity.getIdentity()?.fingerprint;
    const trust = () => { const peer = findPairedPeer(machine); return peer && JSON.stringify([annexPeers.trustOf(peer), peer.kind]); };
    const originalTrust = trust();
    const request = pairingRequestFence(ctx);
    const assertOperation = () => {
      if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current() || !originalTrust || trust() !== originalTrust
        || !agentCalls.isNetworkComputer(machine) || !stillAuthorized(principal, authorizerDeps)
        || annexIdentity.getIdentity()?.fingerprint !== identity || groupProjectNetwork.groupWriteIncarnation() !== incarnation) throw new Error('group_write_authority_retired');
    };
    authority = { key: JSON.stringify([identity, generation, pairing.key, originalTrust, incarnation]), assertOperation,
      assertRequest: () => { assertOperation(); request(); } };
  }
  const body = await readAgentCallBody(ctx);
  if (body === undefined) return;
  if (ctx.requireMtls()) return;
  try {
    authority?.assertRequest();
    if (kind === 'sync') sendJson(ctx.res, 200, await groupProjectNetwork.receiveGroupProjectSync(machine, body));
    else if (kind === 'write') {
      const result = await groupProjectNetwork.receiveGroupProjectWrites(machine, body, authority);
      authority?.assertRequest();
      sendJson(ctx.res, 200, result);
    }
    // #3547: the sender is the authenticated computer, never a field in the body.
    else if (kind === 'create') sendJson(ctx.res, 200, await groupProjectNetwork.receiveGroupProjectCreate(machine, body));
    else if (kind === 'create-capabilities') sendJson(ctx.res, 200, groupProjectNetwork.groupProjectCreateCapabilities());
    // #3548: read-only, answered for the authenticated computer; refusals all read as not found.
    else if (kind === 'roster') sendJson(ctx.res, 200, await groupProjectNetwork.receiveGroupProjectRoster(machine, body));
    else {
      groupProjectNetwork.receiveGroupProjectChanged(machine, body);
      sendJson(ctx.res, 200, { ok: true });
    }
  } catch (err) {
    if (kind === 'write' && err instanceof Error && ['group_write_authority_retired', 'pairing_request_retired'].includes(err.message)) {
      sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return;
    }
    const invalid = err instanceof Error && err.name === 'GroupProjectNetworkError';
    if (kind === 'write' && !invalid) {
      // telemetry-exempt: never log private write results or native errors; the caller must reconcile read-only.
      sendJson(ctx.res, 500, { error: 'failed', message: 'The group write outcome is unknown. Reconcile through group sync or changed reads; do not submit it again.' }); return;
    }
    if (!invalid) {
      appLog('core:annex', 'warn', 'Network group project request failed', { meta: { kind, error: err instanceof Error ? err.message : String(err) } });
    }
    // #3548: a roster failure says only that it failed: no message, no paths.
    if (kind === 'roster') { sendJson(ctx.res, invalid ? 400 : 500, { error: invalid ? 'invalid_request' : 'failed' }); return; }
    sendJson(ctx.res, invalid ? 400 : 500, { error: invalid ? 'invalid_request' : 'failed', message: err instanceof Error ? err.message : String(err) });
  }
}

/** Content responses use their own route rather than the small agent-call envelope. */
async function handleNetworkHandoffTransferRoute(ctx: AnnexRouteContext): Promise<void> {
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const machine = agentCallPeer(ctx);
  if (!machine) { ctx.req.resume(); sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
  const body = await readAgentCallBody(ctx);
  if (body === undefined || ctx.requireMtls()) return;
  if (agentCallPeer(ctx) !== machine) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
  try {
    const beforeRead = () => {
      if (ctx.principal?.via === 'reverse' && !reverseRequestLive(ctx.req) || !stillAuthorized(ctx.principal, authorizerDeps) || agentCallPeer(ctx) !== machine) throw tagHandoffTransferError(new Error('authorization_revoked'), 'peer_or_link');
    };
    const reply = await receiveHandoffTransfer(machine, body, beforeRead);
    if (ctx.requireMtls()) return;
    if (agentCallPeer(ctx) !== machine) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
    sendJson(ctx.res, 200, reply);
  } catch (error) {
    const diagnostic = handoffTransferDiagnostic(error);
    appLog('core:annex', 'warn', 'Handoff transfer refused', { meta: { diagnostic, operation: (body as { op?: unknown })?.op === 'read' ? 'read' : 'manifest', via: ctx.principal.via } });
    sendJson(ctx.res, error instanceof HandoffTransferBusy ? 503 : 400, { error: 'handoff_transfer_refused', reason: diagnostic });
  }
}

/** Human file offers have separate storage/DTOs and never enter agent/code-handoff admission. */
async function handleNetworkArtifactRoute(ctx: AnnexRouteContext, transfer: boolean): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const machine = agentCallPeer(ctx), principal = { ...ctx.principal };
  const owner = machine && artifactPeerOwner(findPairedPeer(machine));
  if (!machine || !owner) { ctx.req.resume(); sendJson(ctx.res, 403, { error: 'artifact_refused' }); return; }
  const pairing = humanPairings.capture(machine), server = tlsServer, generation = serverGeneration, identity = annexIdentity.getIdentity()?.fingerprint;
  const priorPublication = ctx.assertRecoveryCurrent;
  const current = combinePrivateReadAssertions(priorPublication, () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current() || !identity || annexIdentity.getIdentity()?.fingerprint !== identity
      || !stillAuthorized(principal, authorizerDeps) || agentCallPeer(ctx) !== machine || artifactPeerOwner(findPairedPeer(machine)) !== owner
      || !reverseRequestLive(ctx.req) || ctx.req.aborted || ctx.req.socket?.destroyed || ctx.res.destroyed) throw new Error('artifact_authorization_retired');
  });
  ctx.assertRecoveryCurrent = current;
  let body: unknown;
  try {
    current(); body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readCappedBody(ctx.req, HANDOFF_ARTIFACT_LIMITS.bodyBytes))); current();
  } catch (error) {
    if (isBodyTooLarge(error)) sendPrivateJson(ctx.res, 413, { error: 'artifact_bounds_exceeded' }, current);
    else sendPrivateJson(ctx.res, 400, { error: 'artifact_invalid' }, current);
    ctx.req.resume(); return;
  }
  try {
    const authority = { machine, owner, current };
    if (transfer) {
      const result = await artifactHost().transfer(authority, body);
      ctx.assertRecoveryCurrent = combinePrivateReadAssertions(current, result.current);
      sendPrivateJson(ctx.res, 200, result.body, ctx.assertRecoveryCurrent);
    } else {
      const result = await artifactHost().network(authority, body); current();
      sendPrivateJson(ctx.res, 200, result, current);
    }
  } catch (error) {
    const failure = artifactFailure(error);
    // No raw native error, filename, matched value, body or private pairing owner enters diagnostics.
    sendPrivateJson(ctx.res, failure.code === 'busy' ? 503 : failure.code === 'outcome_unknown' ? 500 : 400,
      { error: `artifact_${failure.code}`, ...(failure.code === 'secret_blocked' && { findingClasses: failure.findingClasses }) }, current);
  }
}

async function handleNetworkConnectionsRoute(ctx: AnnexRouteContext): Promise<void> {
  const machine = agentCallPeer(ctx);
  if (!machine) { ctx.req.resume(); sendJson(ctx.res, 403, { error: 'not_a_computer', message: 'Only a computer in this Annex Network can share connections here.' }); return; }
  const publication = agentCalls.captureConnectionDirectionsPublication(machine);
  const current = () => publication.current() && (agentCalls.directionSyncPaused() || publication.membershipCurrent());
  const body = await readAgentCallBody(ctx);
  if (body === undefined) return;
  if (ctx.requireMtls()) return;
  const outcome = await trackOperation('Annex apply shared connections', () =>
    agentCalls.receiveDirections(machine, body, Date.now(), publication));
  // Answered with this machine's own share, so the sender has it even if this one can't reach it.
  if ('applied' in outcome) {
    if (!current()) { sendJson(ctx.res, 403, { error: 'pairing_changed' }); return; }
    const pausedAtAdmission = outcome.directionsPaused === true || agentCalls.directionSyncPaused();
    const shared = pausedAtAdmission ? [] : await agentCalls.shareForAnswer(machine);
    if (!current()) { sendJson(ctx.res, 403, { error: 'pairing_changed' }); return; }
    const paused = pausedAtAdmission || agentCalls.directionSyncPaused();
    const directions = paused ? [] : shared;
    sendJson(ctx.res, 200, { ...outcome, ...(paused && { directionsPaused: true }), directions, controller: agentCalls.federationControllerForShare(), epoch: publication.epoch });
  }
  else sendJson(ctx.res, outcome.status, { error: outcome.error, message: outcome.message });
}

/** Sends a phone its network view on every connection it has open here, at once. */
function tellPhoneNow(fingerprint: string): void {
  const frame = JSON.stringify({ type: 'network:changed', payload: networkForPhone(fingerprint) });
  for (const client of wss?.clients ?? []) {
    if (client.readyState === WebSocket.OPEN && wsPeerFingerprints.get(client) === fingerprint) safeSend(client, frame);
  }
}

let networkPushTimer: ReturnType<typeof setTimeout> | null = null;

/** Tells each member phone connected here that the network changed, with its new view. */
function pushNetworkToPhones(): void {
  if (networkPushTimer) return;
  networkPushTimer = setTimeout(() => {
    networkPushTimer = null;
    for (const client of wss?.clients ?? []) {
      const fp = wsPeerFingerprints.get(client);
      if (client.readyState !== WebSocket.OPEN || !socketStillPaired(client) || !isPhoneMember(fp)) continue;
      safeSend(client, JSON.stringify({ type: 'network:changed', payload: networkForPhone(fp) }));
    }
  }, 100);
  networkPushTimer.unref?.();
}

async function handleMobileCapabilitiesRoute(ctx: AnnexRouteContext): Promise<void> {
  // This feature is intentionally absent from the known control list until its separate reviewed activation.
  const patchReady = deletePatchExecutorEnabled() && !!ctx.mobilePrincipal && annexControl.peerAgreedFeature(ctx.mobilePrincipal, DELETE_PATCH_EXECUTOR_FEATURE as Parameters<typeof annexControl.peerAgreedFeature>[1]);
  sendJson(ctx.res, 200, {
    client: localAnnexClientInfo(),
    version: 1, epoch: mobileCommands.epoch, controlAuth: 'mtls-pinned-client',
    controlAvailable: !!ctx.mobilePrincipal, commands: MOBILE_COMMAND_TYPES.filter(type => type !== DELETE_PATCH_COMMAND || patchReady),
    ...(patchReady && { deleteSavePatch: DELETE_PATCH_CAPABILITY }),
    appSettings: { version: 1, path: '/api/v1/app/settings', writes: ['richChatContent', ...REMOTE_APP_SETTING_DEFINITIONS.map((row) => row.key)] },
    groupRoles: { version: 1, capability: HUMAN_GROUP_ROLES_CAPABILITY, path: '/api/v1/group-projects/{groupProjectId}/roles', outcomePath: '/api/v1/group-projects/{groupProjectId}/roles/operations/{operation}', localDesktopOnly: true, phoneAllowed: true, methods: ['GET', 'POST'], outcomeMethod: 'GET' },
    handoffs: { ...MOBILE_HANDOFF_CAPABILITY, enabled: handoffControlAvailable(ctx.mobilePrincipal) },
    ...MOBILE_PAIRED_CONTROLS,
    groupCreate: { version: 1, capability: MOBILE_GROUP_CREATE_CAPABILITY, command: 'group.create', submitPath: '/api/v1/mobile/commands?receiptVersion=1', outcomePath: '/api/v1/mobile/command-receipt?epoch={epoch}&commandId={commandId}', resultOnGetOnly: true, pairedDesktopOnly: true },
    commandReceipts: { version: 1, submitPath: '/api/v1/mobile/commands?receiptVersion=1', path: '/api/v1/mobile/command-receipt?epoch={epoch}&commandId={commandId}', pendingStatus: 202 },
    pairing: { sessionRevokePath: '/api/v1/mobile/pairing',
      selfRevoke: { version: 1, reviewPath: '/api/v1/mobile/pairing', method: 'DELETE', reviewTtlMs: 60_000 },
      recovery: { version: 1, path: '/api/v1/annex/pairing/recovery', method: 'POST', actions: ['show-code', 'allow-pairing'] },
    },
    richContent: { version: 1, enabled: isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG), maximumBytes: 8 * 1024 * 1024,
      zipListing: { version: 1, caps: ZIP_LISTING_CAPS } },
    receivedArtifacts: { version: 1, enabled: receivedArtifactPreviewsEnabled(), listPath: RECEIVED_ARTIFACT_PREVIEW_ROUTES.list,
      contentPath: RECEIVED_ARTIFACT_PREVIEW_ROUTES.content, previewStagingMaxBytes: RECEIVED_ARTIFACT_PREVIEW_LIMITS.stagingBytes },
    // Where a chat link points, and a folder's listing (#3208). Behind richContent.enabled like /content.
    chatStat: { version: 1, path: '/api/v1/mobile/agents/{agentId}/stat', maxPaths: MAX_STAT_PATHS },
    chatLinks: { version: 1, path: '/api/v1/mobile/agents/{agentId}/link?href={href}', maxEntries: MOBILE_LINK_MAX_ENTRIES, cursorParam: 'cursor' },
    // Browsing and reading a project or an agent's worktree a page or a chunk at a time (#3718): the read half of the Files route.
    projectFiles: MOBILE_PROJECT_FILES_CAPABILITY,
    attachments: MOBILE_ATTACHMENTS_CAPABILITY,
    fileAttachments: FILE_ATTACHMENTS_CAPABILITY,
    events: { transport: 'annex-websocket', replayRequest: 'mobile:replay', queueState: 'queue_state' },
    projectManagement: PROJECT_MANAGEMENT_CAPABILITY,
    managedCreate: { version: 1 },
    createOptions: { version: 1, path: '/api/v1/mobile/projects/{projectId}/create-options' },
    agentSettings: { version: 1, path: '/api/v1/mobile/agents/{agentId}/settings' },
    contextWindow: { version: 1 },
    providerControl: { version: 1, preview: 'agent.providerPreview', change: 'agent.providerChange', stoppedAcknowledgment: true, strictStart: true },
    providerControlV2: { version: 2, requestContractVersion: 2, preview: 'agent.providerPreview', change: 'agent.providerChange', selection: 'tagged_model_nullable_effort', applyStartsAgent: false, managedDelivery: 'codex_terminal_no_skills', managedPlatform: managedProviderPlatformCapability() },
    providerStartV2: { version: 2, requestContractVersion: 2, command: 'agent.start', requiredPreconditions: ['expectedProvider', 'expectedNextWake', 'expectedState'], managedDelivery: 'codex_terminal_no_skills', managedPlatform: managedProviderPlatformCapability(), creationEvidence: 'pty_created_selection' },
    // Every agent's live state in one read, for catching up after a reconnect.
    agentState: { version: 1, path: '/api/v1/mobile/agents/state', dispatcherHelpers: { version: 1 } },
    // Machine-qualified agent addresses (#3063): a command's agentId may carry the machine.
    agentAddress: { version: 1, format: '{agentId}@{machine}', snapshotField: 'machine', wrongMachineCode: 'wrong_machine' },
    // Annex Network (#3062): the machines in this phone's network, and joining through the phone.
    ...(annexSettings.networkEnabled() && { network: NETWORK_CAPABILITY }),
    helperRequests: { version: 1, snapshotField: 'helperRequests', commands: ['helper.approve', 'helper.decline'], followUps: ['recheck', 'sleep'] },
    // Ask-first calls and request_grant asks waiting on the user (#3205): any device that controls this computer (a paired
    // phone, or a desktop or phone in its Annex Network) sees and answers them as Needs you does.
    grantRequests: { version: 1, snapshotField: 'grantRequests', events: { opened: GRANT_REQUEST_OPENED_EVENT, resolved: GRANT_REQUEST_RESOLVED_EVENT },
      commands: ['grant.answer'], answers: MOBILE_GRANT_ANSWERS, reviewFeatures: APPROVAL_FEATURES },
    appUpdate: { version: 1, snapshotField: 'appUpdate', event: APP_UPDATE_CHANGED_EVENT,
      commands: ['app.update.check', 'app.update.request', 'app.update.cancel'], approvalCommand: 'grant.answer', approvalModeField: 'updateMode',
      modes: ['now', 'when_idle'], idleWaitMs: APP_UPDATE_IDLE_WAIT_MS },
    chatControls: { version: 1 },
    // The composer's / menu: a live chat snapshot's `slashCommands`, updated by `commands_available` events.
    slashCommands: { version: 1, snapshotField: 'slashCommands', event: 'commands_available', maxCommands: MOBILE_SLASH_COMMANDS_MAX },
    // A paired phone has full control (#2462): persistent approvals and Free Agent Mode, as on the desktop.
    permissions: { version: 1, persistentApprovals: MOBILE_PERSISTENT_APPROVALS, freeAgentMode: true },
    // Saved Access (#3207): `access` on agent rows and settings, and in agent.create and agent.update.
    access: { version: 1 },
    // Durable agents' `orchestration` in the catalog and settings; agent.create and agent.update take it (#2228).
    orchestration: { version: 1 },
    idempotency: { scope: 'peer-and-epoch', maxEntries: MOBILE_COMMAND_MAX_ENTRIES, ttlMs: MOBILE_COMMAND_TTL_MS },
    projectState: { version: 1 },
    // Pin and Mark inactive of a project in a `projectLinks` group apply to all its copies; entries carry `linked: true`.
    linkedProjectState: { version: 1 },
    projectLinks: { version: 1, snapshotField: 'projectLinks', event: MOBILE_PROJECT_LINKS_EVENT },
    finishedQuickAgents: { version: 1 },
    // A snapshot over its limit says what it left out in `snapshotTruncated`; these fetch canvases.
    snapshotTruncation: { version: 1, canvasPaths: { project: '/api/v1/mobile/canvas/{projectId}', app: '/api/v1/mobile/canvas' } },
    // The whole of an event sent as a preview (one with `truncated`), and approving a large request after fetching it (#2731).
    fullEvents: { version: 1, path: '/api/v1/mobile/agents/{agentId}/chat/events/{seq}?sessionId={sessionId}', maximumBytes: FULL_EVENT_MAX_BYTES, approvalField: 'reviewedDigest' },
    // Connect with `?iconRefs=1` and a snapshot carries `iconRefs` in place of image bytes.
    iconRefs: { version: 1, connectParam: 'iconRefs=1', clientParam: 'client=mobile', paths: { agent: '/api/v1/icons/agent/{agentId}?v={version}', project: '/api/v1/icons/project/{projectId}?v={version}' } },
    // Shells at the project root or an agent's worktree, and an agent's own PTY (#2476).
    terminal: { version: 1, projectShell: true, agentShell: true, agentAttach: true,
      maxShellsPerConnection: MAX_SHELLS_PER_CONNECTION, maxInputLength: MAX_PTY_INPUT_SIZE },
    // A dropped connection's shells wait this long for `pty:reattach-shell` from the same device (#3843).
    shellReattach: { version: 1, graceSeconds: SHELL_REATTACH_GRACE_MS / 1000 },
    // The app-wide Dispatcher (#2533): the snapshot's `dispatcher`, dispatcher:changed and dispatcher.setEnabled.
    dispatcher: dispatcherCapability(dispatcherAgentView),
    // App-wide helper presets (#2671). It lists only what works now.
    helperRouting: helperRoutingCapability(),
    ...phoneRoutes(),
  });
}

/**
 * The hosts this machine gives out (pairing link and phone routes): its own
 * addresses, then the name the person says it's also reachable as, such as its
 * tailnet name (#3058). A server bound to one address is only reachable there.
 */
function advertisedHosts(): string[] {
  return withReachableAs(pairingHosts(os.networkInterfaces(), boundHost), boundHost, annexSettings.getSettings().reachableAs);
}

/**
 * Every address this desktop answers on (LAN first, then Tailscale), so a
 * paired phone can move between home Wi-Fi and Tailscale, and one paired before
 * Tailscale was set up learns it. Phones only connect over TLS and check the
 * pinned certificate at each address, so this is a hint, never trust.
 */
function phoneRoutes(): { routes?: { hosts: string[]; port: number } } {
  if (!tlsServer || !serverPort) return {};
  const hosts = advertisedHosts();
  return hosts.length > 0 ? { routes: { hosts, port: serverPort } } : {};
}

const selfPairingReviews = new SelfPairingReviews();

async function handleMobilePairingReviewRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  const peer = findPairedPeer(ctx.principal.fingerprint);
  if (!peer) { sendJson(ctx.res, 409, { error: 'pairing_changed_reopen_required' }); return; }
  const current = pairingRequestFence(ctx), pairing = humanPairings.capture(ctx.principal.fingerprint);
  const mode = mobileSessionPeers.has(peer.fingerprint) ? 'session' : 'persistent';
  try {
    current();
    if (mode === 'persistent') annexPeers.assertSavedPairingCurrent({ ...annexPeers.trustOf(peer), kind: peer.kind });
    if (!pairing.key) throw new Error('pairing_changed');
    const review = selfPairingReviews.issue(pairing.key + ':' + serverGeneration, current);
    current();
    sendJson(ctx.res, 200, { version: 1, pairingMode: mode, review, expiresInMs: 60_000 });
  } catch { sendJson(ctx.res, 409, { error: 'pairing_review_unavailable' }); }
}

async function handleMobilePairingDeleteRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  const fingerprint = ctx.principal.fingerprint, peer = findPairedPeer(fingerprint);
  if (!peer) { sendJson(ctx.res, 409, { error: 'pairing_changed_reopen_required' }); return; }
  const current = pairingRequestFence(ctx), session = mobileSessionPeers.get(fingerprint);
  const pairing = humanPairings.capture(fingerprint), reviewOwner = pairing.key + ':' + serverGeneration;
  // Copy original trust BEFORE reading even an empty/delayed body. Legacy has
  // no durable intent ID: every new request captures a new original witness.
  const expected = { ...annexPeers.trustOf(peer), kind: peer.kind };
  const original: SelfPairingWitness = session ? { mode: 'session', current: () => {
    current(); if (mobileSessionPeers.get(fingerprint) !== session) throw new Error('pairing_changed');
  } } : { mode: 'persistent', member: peer.role === 'member', current: () => {
    current(); annexPeers.assertSavedPairingCurrent(expected);
  } };
  let bytes: Buffer;
  try { original.current(); bytes = await readCappedBody(ctx.req, 1024); original.current(); }
  catch { sendJsonAndDrain(ctx.req, ctx.res, 409, { error: 'pairing_changed_reopen_required' }); return; }
  if (bytes.length) {
    let value: unknown;
    try { value = JSON.parse(bytes.toString('utf8')); } catch { sendJson(ctx.res, 400, { error: 'invalid_pairing_review' }); return; }
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2
      || Object.keys(value).some(key => key !== 'version' && key !== 'review')
      || (value as { version?: unknown }).version !== 1 || !pairing.key
      || !selfPairingReviews.consume((value as { review?: unknown }).review, reviewOwner, original.current)) {
      sendJson(ctx.res, 409, { error: 'pairing_review_required' }); return;
    }
  }
  const outcome = removeOwnPairing({ current, capture: () => original,
    assertWritable: annexPeers.assertPairingStoreWritable,
    noteMemberRemoval: () => { original.current(); annexPeers.assertPairingStoreWritable(); membership.noteLocalRemoval(fingerprint); },
    removeSaved: () => annexPeers.removePeerIfCurrent(expected, original.current),
    removeSession: () => { original.current(); mobileSessionPeers.delete(fingerprint); devicesChanged(); },
    finish: witness => {
      // A saved shadow is unrelated to a removed effective session. Let its
      // connections reauthorize normally; never revoke it by fingerprint.
      if (witness.mode === 'session' && annexPeers.getPeer(fingerprint)) return;
      if (findPairedPeer(fingerprint)) throw new Error('pairing_changed');
      awaitingFirstConnection.delete(fingerprint); loggedRefusals.delete(fingerprint);
      forgetReviewedBy(fingerprint); endShellsOfPeer(fingerprint);
      if (findPairedPeer(fingerprint)) throw new Error('pairing_changed');
      // Its voice calls end now, with the pairing, not at the next admission recheck.
      voiceDeviceEnded(fingerprint);
      closePeerSockets(fingerprint, PEER_REVOKED_CLOSE_CODE, 'peer_not_paired', true);
      networkChannel.closeFor(fingerprint);
    },
  });
  if (outcome.outcome === 'revoked') sendJson(ctx.res, 200, { version: 1, epoch: mobileCommands.epoch, revoked: true, pairingMode: outcome.pairingMode });
  else sendJson(ctx.res, 409, { version: 1, error: outcome.outcome === 'unconfirmed' ? 'pairing_removal_unconfirmed' : 'pairing_removal_refused', outcome: outcome.outcome });
}

/** Original principal/process/request lifetime; never substitute a new pairing. */
function pairingRequestFence(ctx: AnnexRouteContext): () => void {
  const server = tlsServer, generation = serverGeneration, pairing = humanPairings.capture(ctx.principal.fingerprint);
  return () => {
    ctx.assertRecoveryCurrent?.();
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current()
      || !stillAuthorized(ctx.principal, authorizerDeps) || !reverseRequestLive(ctx.req)
      || ctx.req.aborted || ctx.res.destroyed || ctx.req.socket?.destroyed) throw new Error('pairing_request_retired');
  };
}

async function handlePairingRecoveryRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const current = pairingRequestFence(ctx);
  let raw: unknown;
  try { current(); raw = JSON.parse((await readCappedBody(ctx.req, 1024)).toString('utf8')); }
  catch { sendJsonAndDrain(ctx.req, ctx.res, 400, { error: 'invalid_pairing_recovery_request' }); return; }
  const request = parsePairingRecoveryRequest(raw);
  if (!request) { sendJson(ctx.res, 400, { error: 'invalid_pairing_recovery_request' }); return; }
  const boundedStatus = () => {
    const status = getStatus();
    return status.pairingUrl && status.pairingUrl.length <= 8192 && status.pairingHosts?.length
      && status.pairingHosts.length <= 16 && status.pairingHosts.every(host => host.length > 0 && host.length <= 253) ? status : null;
  };
  const outcome = await recoverPairing(request.action, {
    current, assertWritable: annexPeers.assertPairingStoreWritable,
    prepare: async () => ({ available: !!tlsServer?.listening && !!serverPort && !!boundedStatus(), paused: pairingPaused }),
    issueCode: action => {
      current(); annexPeers.assertPairingStoreWritable();
      if (pairingPaused && action !== 'allow-pairing') throw new Error('pairing_paused');
      if (action === 'allow-pairing') allowPairingAgain(); else regeneratePin();
      current();
      const status = boundedStatus();
      if (!status?.pairingUrl || !status.pairingHosts || pairingPaused) throw new Error('pairing_unavailable');
      current(); broadcastToAllWindows(IPC.ANNEX.STATUS_CHANGED, status);
      return { version: 1, pairingUrl: status.pairingUrl, pairingHosts: status.pairingHosts, port: serverPort, expiresAt: currentPinIssuedAt + PIN_TTL_MS };
    },
  });
  // The await above is another retirement boundary. Never serialize stale secret bytes.
  try { current(); } catch { sendJson(ctx.res, 409, { outcome: 'unconfirmed' }); return; }
  sendJson(ctx.res, outcome.outcome === 'ready' ? 200 : 409, outcome);
}

/**
 * Every agent's live state in one read, for a phone catching up after a reconnect: what it missed
 * while away (a sleep, a turn's end, an answered request) never reaches it as events. Cheap: in-memory
 * runtime state and agent configs only, no transcripts.
 */
async function handleMobileAgentStateRoute(ctx: AnnexRouteContext): Promise<void> {
  try {
    const state = (agentId: string) => {
      const runtime = getAgentRuntime(agentId);
      const chat = runtime?.kind === 'chat' && runtime.isRunning() ? runtime : null;
      const sessionState = chat ? chat.getState() : null;
      return {
        sessionId: chat ? chat.getSessionId?.() ?? null : null,
        sessionState,
        detailedStatus: isAgentRunning(agentId) ? getDetailedStatus(agentId) : null,
        pendingPermission: permissionQueue.listPendingForAgent(agentId).length > 0 || sessionState === 'waiting_permission',
        pendingQuestion: sessionState === 'waiting_input',
      };
    };
    const agents: object[] = [];
    const localRead = readLocalQuickProjects();
    const localProjects = localRead ? await localRead : [];
    const projects = await projectStore.list();
    reconcileLocalQuickAgents(localProjects.filter((local) => projects.some((project) => project.id === local.id && project.path === local.path)));
    for (const project of projects) {
      for (const d of (await agentConfig.listDurable(project.path)).filter((a) => !isDisposedAgent(a) && !a.controllerHelper)) {
        agents.push({
          agentId: d.id, projectId: project.id, kind: 'durable',
          status: isAgentRunning(d.id) ? 'running' : 'sleeping',
          hasSession: !!d.lastSessionId, lastActivityAt: lastActivityAt(d.id, d.createdAt),
          ...state(d.id),
        });
      }
    }
    const dispatcher = activeDispatcher();
    if (dispatcher) {
      const d = dispatcher.config;
      agents.push({
        agentId: d.id, projectId: DISPATCHER_PROJECT_ID, kind: 'durable', isDispatcher: true,
        status: isAgentRunning(d.id) ? 'running' : 'sleeping',
        hasSession: !!d.lastSessionId, lastActivityAt: lastActivityAt(d.id, d.createdAt),
        ...state(d.id),
      });
    }
    // A running Dispatcher helper's approvals, shown as the Dispatcher asking; its chat routes stay closed (#5685).
    // The Dispatcher's name as the snapshot shows it, on or off.
    const dispatcherName = dispatcherRecord()?.name;
    for (const helper of await mobileDispatcherHelpers.runningDispatcherHelpers()) {
      const helperId = helper.id;
      const { detailedStatus, pendingPermission } = state(helperId);
      const queued = permissionQueue.listPendingForAgent(helperId);
      // No session id: a helper's sessions aren't readable from a phone.
      const pendingPermissionEvent = mobileDispatcherHelpers.oldestPermissionEvent(helperId, null, queued, helper.name);
      const agentLabel = mobileDispatcherHelpers.dispatcherHelperLabel(dispatcherName, mobileDispatcherHelpers.oldestPermissionRequest(helperId, queued), helper);
      agents.push({
        agentId: helperId, projectId: DISPATCHER_PROJECT_ID, kind: 'durable', status: 'running',
        controllerHelper: true, agentLabel,
        detailedStatus, pendingPermission, pendingQuestion: false, lastActivityAt: lastActivityAt(helperId),
        ...(pendingPermissionEvent && { pendingPermissionEvent }),
      });
    }
    for (const quick of trackedQuickAgents.values()) {
      agents.push({
        agentId: quick.id, projectId: quick.projectId, kind: 'quick', status: quick.status,
        hasSession: false, lastActivityAt: lastActivityAt(quick.id, quick.spawnedAt),
        ...state(quick.id),
      });
    }
    sendJson(ctx.res, 200, { version: 1, epoch: mobileCommands.epoch, agents });
  } catch (err) {
    // telemetry-exempt: the phone keeps its catalog status and retries on the next reconnect.
    appLog('core:annex', 'warn', 'Mobile agent state read failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'agent_state_failed' });
  }
}

const desktopDetailsAuthorized = (ctx: AnnexRouteContext) => {
  const peer = annexPeers.getPeer(ctx.principal.fingerprint);
  return !isRefusal(ctx.reauthorize()) && !!peer && peer.kind === 'desktop'
    && !peer.networkPending && !mobileSessionPeers.has(ctx.principal.fingerprint);
};

/** Only ordinary expanded Details has phone admission; sibling desktop reads keep their gate. */
const phoneExpandedDetailsAuthorized = (ctx: AnnexRouteContext) => {
  const peer = findPairedPeer(ctx.principal.fingerprint);
  return ctx.principal.via === 'direct' && !isRefusal(ctx.reauthorize()) && !!peer && controllerSurface(peer) === 'mobile' && !peer.networkPending;
};

/** Paired-controller display metadata; phones may read expanded Details only. */
async function handleAgentSettingsDetailsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  // Same paired-controller read authority as existing agent settings; recheck after disk reads.
  const peer = findPairedPeer(ctx.principal.fingerprint);
  const phone = !!peer && controllerSurface(peer) === 'mobile';
  const pairing = phone && humanPairings.capture(ctx.principal.fingerprint), server = tlsServer, generation = serverGeneration;
  const authorized = () => phone ? match[2] === 'details' && !!pairing && pairing.current()
    && !!server && server === tlsServer && generation === serverGeneration && !ctx.req.aborted && !ctx.res.destroyed && !ctx.req.socket?.destroyed
    && reverseRequestLive(ctx.req) && phoneExpandedDetailsAuthorized(ctx) : desktopDetailsAuthorized(ctx);
  if (!authorized()) { sendJson(ctx.res, 403, { error: 'desktop_controller_required' }); return; }
  let agentId: string;
  try { agentId = decodeURIComponent(match[1]); }
  catch { sendJson(ctx.res, 400, { error: 'invalid_agent_id' }); return; }
  if (!agentId || agentId.length > 240) { sendJson(ctx.res, 400, { error: 'invalid_agent_id' }); return; }
  const params = new URL(ctx.url, 'http://localhost').searchParams;
  // The selected board takes exactly card, source, member and selection; member is never accepted for any other source.
  const boardQuery = params.get('source') === 'selected-canvas-board';
  const detailsQuery = !params.size ? undefined : boardQuery ? { card: params.get('card'), source: params.get('source'), ...(params.has('member') && { member: params.get('member') }), ...(params.has('selection') && { selection: params.get('selection') }) }
    : { card: params.get('card'), source: params.get('source'), ...(params.has('offset') && { offset: Number(params.get('offset')) }), ...(params.has('projectOffset') && { projectOffset: Number(params.get('projectOffset')) }), ...(params.has('selection') && { selection: params.get('selection') }) };
  if (match[2] === 'details' && detailsQuery !== undefined && ([...params.keys()].some((key) => !(boardQuery ? ['card', 'source', 'member', 'selection'] : ['card', 'source', 'offset', 'projectOffset', 'selection']).includes(key))
    || [...params.keys()].some((key) => params.getAll(key).length !== 1) || ['offset', 'projectOffset'].some((key) => params.has(key) && !/^(0|[1-9]\d{0,3})$/.test(params.get(key)!)) || !isRemoteDetailsQuery(detailsQuery))) {
    sendJson(ctx.res, 400, { error: 'invalid_details_query' }); return;
  }
  const changesQuery = { scope: params.get('scope'), ...(params.has('offset') && { offset: Number(params.get('offset')) }), ...(params.has('fileKey') && { fileKey: params.get('fileKey') }) };
  if (match[2] === 'changes' && ([...params.keys()].some((key) => !['scope', 'offset', 'fileKey'].includes(key))
    || [...params.keys()].some((key) => params.getAll(key).length !== 1) || params.has('offset') && !/^(0|[1-9]\d{0,4})$/.test(params.get('offset')!) || !isRemoteChangesQuery(changesQuery))) {
    sendJson(ctx.res, 400, { error: 'invalid_changes_query' }); return;
  }
  const result = match[2] === 'changes' && isRemoteChangesQuery(changesQuery) ? await readRemoteAgentChanges(agentId, changesQuery, authorized) : match[2] === 'details'
    ? await readRemoteAgentDetails(agentId, authorized, detailsQuery && isRemoteDetailsQuery(detailsQuery) ? detailsQuery : undefined)
    : await readRemoteAgentSettings(agentId, authorized);
  if (!authorized()) { sendJson(ctx.res, 403, { error: 'settings_read_refused' }); return; }
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (result.status === 429) ctx.res.setHeader('Retry-After', '1');
  sendJson(ctx.res, result.status, result.body);
}

/** Selected role metadata only: the exact ordinary Details desktop gate, not controller-history authority. */
async function handleSelectedDispatcherDetailsRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  const authorized = () => desktopDetailsAuthorized(ctx);
  if (!authorized()) { sendJson(ctx.res, 403, { error: 'desktop_controller_required' }); return; }
  // Selection belongs to this pinned host. No caller id, address, role or path is accepted; only a Connections
  // source page or Actions relationship page of the host-selected role, parsed as strictly as ordinary Details pages.
  const params = new URL(ctx.url, 'http://localhost').searchParams;
  const actions = params.get('card') === 'actions', allowedKeys = actions ? ['card', 'source', 'offset', 'selection'] : ['card', 'source', 'offset', 'projectOffset'];
  const query = !params.size ? undefined : actions
    ? { card: params.get('card'), source: params.get('source'), ...(params.has('offset') && { offset: Number(params.get('offset')) }), ...(params.has('selection') && { selection: params.get('selection') }) }
    : { card: params.get('card'), source: params.get('source'), ...(params.has('offset') && { offset: Number(params.get('offset')) }), ...(params.has('projectOffset') && { projectOffset: Number(params.get('projectOffset')) }) };
  const valid = query === undefined || ![...params.keys()].some((key) => !allowedKeys.includes(key) || params.getAll(key).length !== 1)
    && !['offset', 'projectOffset'].some((key) => params.has(key) && !/^(0|[1-9]\d{0,3})$/.test(params.get(key)!))
    && (actions ? isSelectedDispatcherActionsQuery(query) : isSelectedDispatcherConnectionsQuery(query));
  if (!valid) { sendJson(ctx.res, 400, { error: 'invalid_dispatcher_details_query' }); return; }
  const result = await readSelectedDispatcherDetails(authorized, query && (isSelectedDispatcherActionsQuery(query) || isSelectedDispatcherConnectionsQuery(query)) ? query : undefined);
  if (!authorized()) { sendJson(ctx.res, 403, { error: 'details_read_refused' }); return; }
  if (result.status === 200) {
    let current = false;
    try { current = result.receipt?.current() === true; }
    catch { /* telemetry-exempt: a final admission failure withholds all private evidence. */ }
    if (!current) { sendJson(ctx.res, 409, { error: 'dispatcher_role_changed' }); return; }
  }
  if (result.status === 429) ctx.res.setHeader('Retry-After', '1');
  sendJson(ctx.res, result.status, result.body);
}

/** A separate read surface: controller history never enters phone routes or event replay. */
async function handleControllerChatRoute(ctx: AnnexRouteContext, sessions = false): Promise<void> {
  if (ctx.requireMtls()) return;
  const machine = ctx.principal.fingerprint;
  const authorized = () => {
    const peer = annexPeers.getPeer(machine);
    return stillAuthorized(ctx.principal, authorizerDeps) && isDesktopNetworkMember(machine) && !peer?.networkPending;
  };
  const result = await readControllerChat(machine, new URL(ctx.url, 'http://localhost').searchParams, sessions, authorized);
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (result.status === 429) ctx.res.setHeader('Retry-After', '1');
  sendJson(ctx.res, result.status, result.body);
}

async function handleMobileChatRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const epoch = mobileCommands.epoch;
  try {
    const agentId = decodeURIComponent(match[1]);
    // Direct desktop quick launches are not Annex's phone-tracked quick list.
    // Admit only their exact attested current runtime under desktop read rights.
    const quickRead = desktopDetailsAuthorized(ctx) ? await resolveReadOnlyQuickChatTarget(agentId, () => desktopDetailsAuthorized(ctx)) : null;
    const durable = quickRead ? null : await findMobileAgent(agentId);
    if (!quickRead && (!durable || isDisposedAgent(durable.config)) && !trackedQuickAgents.has(agentId)) {
      sendJson(ctx.res, 404, { error: 'agent_not_found' }); return;
    }
    const query = new URL(ctx.url, 'http://localhost').searchParams;
    const requestedSession = query.get('sessionId') ?? undefined;
    const beforeSeq = query.has('beforeSeq') ? Number(query.get('beforeSeq')) : undefined;
    const limit = query.has('limit') ? Number(query.get('limit')) : 2000;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000
      || (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1))
      || (requestedSession !== undefined && (requestedSession.length === 0 || requestedSession.length > 256))) {
      sendJson(ctx.res, 400, { error: 'invalid_query' }); return;
    }
    if (quickRead && (beforeSeq !== undefined || requestedSession !== undefined && requestedSession !== quickRead.sessionId)) { sendJson(ctx.res, 404, { error: 'quick_session_unavailable' }); return; }
    const runtime = quickRead?.runtime ?? getAgentRuntime(agentId);
    const liveSessionId = runtime?.kind === 'chat' ? runtime.getSessionId?.() : undefined;
    const admittedNativeId = runtime?.kind === 'chat' ? runtime.getNativeSessionId?.() : undefined;
    const admittedDisplayId = runtime?.getDisplayRunId?.();
    const admittedRegistration = agentRegistry.get(agentId), admittedNonce = admittedRegistration?.nonce;
    const sameLiveRead = () => getAgentRuntime(agentId) === runtime && runtime?.kind === 'chat' && runtime.isRunning()
      && !['sleeping', 'error'].includes(runtime.getState()) && runtime.getSessionId?.() === liveSessionId
      && runtime.getNativeSessionId?.() === admittedNativeId && runtime.getDisplayRunId?.() === admittedDisplayId
      && agentRegistry.get(agentId) === admittedRegistration && agentRegistry.get(agentId)?.nonce === admittedNonce;
    let live = runtime?.kind === 'chat' && runtime.isRunning() && (requestedSession === undefined || liveSessionId === requestedSession);
    const admittedLive = live;
    const admittedDesktopRead = desktopDetailsAuthorized(ctx);
    const readAuthorized = () => mobileCommands.epoch === epoch && stillAuthorized(ctx.principal, authorizerDeps)
      && (!(quickRead || admittedDesktopRead) || desktopDetailsAuthorized(ctx));
    const historyBinding = !quickRead && !trackedQuickAgents.has(agentId) && durable && admittedDesktopRead && admittedLive
      ? captureRemoteSessionHistoryBinding({ agent: durable.config, project: durable.project }, runtime!, readAuthorized) : undefined;
    // A ranged read (#4449): the newest page (or the page before beforeSeq), and for a live session its folds.
    const shownOne = (e: ChatEvent) => phoneChatEvents(agentId, [e])[0] ?? null;
    const ranged = quickRead ? undefined : live && runtime.readTranscriptPage ? await runtime.readTranscriptPage({ beforeSeq, limit, shown: shownOne, whole: true })
      : live ? undefined : await readChatTranscriptPage(agentId, { sessionId: requestedSession, beforeSeq, limit, shown: shownOne });
    const events = quickRead ? (await runtime!.readTranscript({ passive: true, tail: 2001 })).events ?? []
      : ranged ? [] : (await runtime!.readTranscript()).events ?? [];
    if (!readAuthorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    // Refuse before any downstream reader can fall back to global discovery.
    if (admittedLive && !sameLiveRead() || quickRead && !quickRead.current()) { sendJson(ctx.res, 409, { error: 'chat_read_changed' }); return; }
    const sessionId = requestedSession ?? (live ? liveSessionId : ranged ? (ranged.lastSeq !== undefined ? ranged.sessionId ?? undefined : undefined) : events[events.length - 1]?.sessionId);
    live = live && getAgentRuntime(agentId) === runtime && runtime.isRunning() && runtime.getSessionId?.() === sessionId;
    const current = events.filter((e) => e.sessionId === sessionId);
    const rangedHere = ranged?.sessionId === sessionId ? ranged : undefined;
    const fold = rangedHere?.fold ?? chatSessionFold();
    // The Dispatcher's chat comes as its group chat shows it (#3043); the cursor and what's pending still read it all.
    const shown = ranged ? rangedHere?.events ?? [] : phoneChatEvents(agentId, current);
    const eligible = beforeSeq === undefined || ranged ? shown : shown.filter((e) => e.seq < beforeSeq);
    // The agent's folders (#2457): relative paths resolve against the first. Older phones
    // link only absolute paths under them; `contentAnyPath` says any readable path is served (#2478).
    const richContent = isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG);
    // The new quick Details admission needs no file/link roots. Generic
    // agentFolders can recover stores or reuse roots from a prior ID owner.
    const contentRoots = richContent && !quickRead ? await agentFolders(agentId).catch((): string[] => []) : [];
    if (!readAuthorized()) {
      sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return;
    }
    if (admittedLive && !sameLiveRead() || quickRead && !quickRead.current()) { sendJson(ctx.res, 409, { error: 'chat_read_changed' }); return; }
    const pending = live ? (ranged ? pendingOf(fold.pending) : pendingInteractions(current)) : { pendingPermissions: [], pendingQuestions: [] };
    const page = buildChatPage({
      eligible,
      limit,
      pendingPermissions: pending.pendingPermissions,
      pendingQuestions: pending.pendingQuestions,
      metadata: {
        version: 1, epoch: mobileCommands.epoch, agentId, sessionId: sessionId ?? null,
        canStart: !!durable && !isAgentRunning(agentId) && !mobileStartingAgents.has(agentId) && !(isDispatcherOffForStart(agentId)),
        currentSessionId: runtime?.kind === 'chat' ? runtime.getSessionId?.() ?? null : null, readOnly: !live,
        // Display-only identity, never the launch nonce; only the runtime that
        // supplied this page may attest it after the preceding awaits.
        displayRunId: live && admittedDesktopRead ? admittedDisplayId ?? null : null,
        ...(historyBinding && { historyBinding: historyBinding.value }),
        state: live ? runtime.getState() : 'sleeping', capabilities: live ? runtime.getCapabilities?.() ?? null : null,
        lastSeq: ranged ? rangedHere?.lastSeq ?? 0 : current[current.length - 1]?.seq ?? 0,
        contentRoots,
        contentAnyPath: richContent && !quickRead,
        ...(live ? runtime.getQueueState?.() ?? { queuedMessageIds: [], queueStateSeq: 0, queueRemovalSupported: false }
          : { queuedMessageIds: [], queueStateSeq: 0, queueRemovalSupported: false }),
        // The composer's level, model and effort pills, for chat.setLevel / chat.setModel (#2462).
        chatControls: live ? (ranged ? chatControlsOf(fold.controls, runtime.getCapabilities?.()) : chatControls(current, runtime.getCapabilities?.())) : null,
        // The composer's / menu; a page may not reach back to the session's commands_available.
        slashCommands: live ? latestSlashCommands(ranged ? (fold.commands ? [fold.commands] : []) : current) : null,
      },
    });
    if (page.stage !== 'whole') recordChatPageOverflow(page.stage);
    if (page.ok === false) {
      sendJson(ctx.res, 503, page.failure);
      return;
    }
    if (!readAuthorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (historyBinding && !historyBinding.current()) {
      const allowed = readAuthorized();
      sendJson(ctx.res, allowed ? 409 : 403, { error: allowed ? 'chat_read_changed' : 'authorization_revoked' }); return;
    }
    ctx.res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(page.body) });
    ctx.res.end(page.body);
  } catch (err) {
    // telemetry-exempt: do not export transcript content; caller receives a bounded error.
    appLog('core:annex', 'warn', 'Mobile chat snapshot failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'chat_snapshot_failed' });
  }
}

/** Rich content stays behind the desktop setting (on unless saved off or unreadable) and pinned mobile mTLS.
 * Recheck authorization after filesystem IO; revocation may race a preview read.
 * `/content` reads a file or stored image; `/link` resolves a chat link (#3208). */
/**
 * Test seam, unpackaged builds only: rich content reads this host answered (200), per route,
 * so a two-desktop E2E can show a controller's remote chat read its file here (#4668).
 * Counts only; never paths or bytes. Read with `electronApp.evaluate`.
 */
export const MOBILE_RICH_READS_GLOBAL = '__clubhouseMobileRichReads';
function countRichRead(route: 'stat' | 'content' | 'link', query: URLSearchParams): void {
  if (app.isPackaged) return;
  const global = globalThis as Record<string, unknown>;
  const counts = (global[MOBILE_RICH_READS_GLOBAL] ??= { stat: 0, content: 0, media: 0, link: 0 }) as Record<string, number>;
  // `/content` reads a file by path, or a stored image by mediaRef: counted apart.
  counts[route === 'content' && query.has('mediaRef') ? 'media' : route]++;
}

function mobileRichContentRoute(read: (query: URLSearchParams, agentId: string, enabled: () => boolean) => Promise<unknown>, route: 'stat' | 'content' | 'link') {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    const principal = ctx.mobilePrincipal;
    if (!principal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
    const epoch = mobileCommands.epoch;
    const server = tlsServer, generation = serverGeneration;
    const authorized = () => mobileCommands.epoch === epoch && stillAuthorized(ctx.principal, authorizerDeps)
      && tlsServer === server && serverGeneration === generation && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized() || !isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG)) throw new Error('content_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    try {
      const agentId = decodeURIComponent(match[1]);
      const info = await findMobileAgent(agentId);
      if ((!info || isDisposedAgent(info.config)) && !trackedQuickAgents.has(agentId)) {
        sendJson(ctx.res, 404, { error: 'agent_not_found' }); return;
      }
      const query = new URL(ctx.url, 'http://localhost').searchParams;
      const result = await read(query, agentId, () => isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG));
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      ctx.res.setHeader('Cache-Control', 'no-store');
      sendPrivateJson(ctx.res, 200, result, current);
      countRichRead(route, query);
    } catch (err) {
      // telemetry-exempt: paths, bytes and credentials must never enter telemetry.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      if (!isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG)) { sendJson(ctx.res, 404, { error: 'content_unavailable' }); return; }
      if (err instanceof ZipPreviewError) { sendPrivateJson(ctx.res, 422, { error: 'zip_preview_unavailable', reason: err.reason }, current); return; }
      if (err instanceof ZipPreviewBusyError) { sendPrivateJson(ctx.res, 429, { error: 'preview_busy' }, current); return; }
      if (err instanceof ChatFileAccessError) { sendPrivateJson(ctx.res, 404, { error: 'content_unavailable', ...(err.code !== 'not_allowed' && { code: err.code }) }, current); return; }
      if (err instanceof MobileLinkQueryError) { sendJson(ctx.res, 400, { error: 'invalid_query' }); return; }
      sendJson(ctx.res, 404, { error: 'content_unavailable' });
    }
  }, { privateRead: true as const });
}
/**
 * A headless run's transcript for a pinned controller (#4668), from the run
 * records the host's own run views read. Admits a run the host knows: a
 * durable agent, a tracked quick agent, or a quick run it recorded. Rechecks
 * authorization after the read.
 */
const handleRunTranscriptRoute = Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (!ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
  const epoch = mobileCommands.epoch;
  const server = tlsServer, generation = serverGeneration;
  const authorized = () => mobileCommands.epoch === epoch && stillAuthorized(ctx.principal, authorizerDeps)
    && tlsServer === server && serverGeneration === generation && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
  const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => { if (!authorized()) throw new Error('transcript_authorization_revoked'); });
  ctx.assertRecoveryCurrent = current;
  try {
    let agentId: string;
    try { agentId = decodeURIComponent(match[1]); } catch { sendJson(ctx.res, 400, { error: 'invalid_query' }); return; } // telemetry-exempt: a malformed id is answered.
    if (!isRunTranscriptAgentId(agentId)) { sendJson(ctx.res, 404, { error: 'agent_not_found' }); return; }
    const durable = await findMobileAgent(agentId);
    if ((!durable || isDisposedAgent(durable.config)) && !trackedQuickAgents.has(agentId) && !knownQuickAgents().has(agentId)) {
      sendJson(ctx.res, 404, { error: 'agent_not_found' }); return;
    }
    const body = await readRunTranscriptBody(new URL(ctx.url, 'http://localhost').searchParams, agentId);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    sendPrivateJson(ctx.res, 200, JSON.parse(body), current);
  } catch (err) {
    // telemetry-exempt: transcript content and paths must never enter telemetry.
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (err instanceof RunTranscriptQueryError) { sendJson(ctx.res, 400, { error: 'invalid_query' }); return; }
    if (err instanceof RunTranscriptTooLargeError) { sendJson(ctx.res, 413, { error: 'transcript_too_large' }); return; }
    if (err instanceof RunTranscriptRefusedError) { sendJson(ctx.res, 404, { error: 'run_record_unavailable' }); return; }
    appLog('core:annex', 'warn', 'Mobile run transcript read failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'transcript_read_failed' });
  }
}, { privateRead: true as const });

const handleMobileStatRoute = mobileRichContentRoute(readMobileChatStat, 'stat');
const handleMobileContentRoute = mobileRichContentRoute(readMobileChatContent, 'content');
const handleMobileLinkRoute = mobileRichContentRoute(readMobileChatLink, 'link');

let annexChatParityHost: ReturnType<typeof createDefaultAnnexChatParityHost> | null = null;
function getAnnexChatParity() {
  return (annexChatParityHost ??= createDefaultAnnexChatParityHost({
    findAgent: async (agentId) => {
      const info = await findMobileAgent(agentId);
      if (!info || isDisposedAgent(info.config)) return null;
      return { projectPath: info.project.path };
    },
    isTrackedQuickAgent: (agentId) => trackedQuickAgents.has(agentId),
  }));
}

/**
 * Paired-controller chat parity writes (#4668): pinned mTLS, `controlsThisMachine`,
 * `withSettingsSurface`, strict query/body/UTF-8 size caps, and authorization
 * rechecked at commit (returning `409 committed` if revoked after commit).
 */
function chatParityWriteRoute(
  maxBodyBytes: number,
  run: (rawAgentId: string, rawBody: Buffer, authorized: () => boolean) => Promise<ChatParityReply>,
  errorCode: string,
) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { ctx.req.resume(); return; }
    const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration, epoch = mobileCommands.epoch;
    const peer = findPairedPeer(principal.fingerprint);
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJsonAndDrain(ctx.req, ctx.res, 403, { error: 'peer_role_not_allowed' });
      return;
    }
    const pairing = humanPairings.capture(principal.fingerprint);
    const authorized = () => {
      const currentPeer = findPairedPeer(principal.fingerprint);
      return !!server && server === tlsServer && generation === serverGeneration
        && mobileCommands.epoch === epoch && pairing.current()
        && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
        && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
        && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
    };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized()) throw new Error('chat_parity_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    const query = new URL(ctx.url, 'http://localhost').searchParams;
    if ([...query.keys()].length > 0) {
      sendJsonAndDrain(ctx.req, ctx.res, 400, { error: 'invalid_query' });
      return;
    }
    let rawBody: Buffer;
    try {
      rawBody = await readCappedBody(ctx.req, maxBodyBytes);
    } catch (error) {
      // telemetry-exempt: never log raw request bytes or paths.
      if (isBodyTooLarge(error)) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'body_too_large' }); return; }
      sendJsonAndDrain(ctx.req, ctx.res, 400, { error: 'invalid_body' });
      return;
    }
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    let committed = false;
    try {
      const reply = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () =>
        run(match[1], rawBody, authorized),
      );
      committed = reply.committed === true || (reply.status === 409 && reply.body.committed === true);
      if (reply.status === 409 && reply.body.committed === true) {
        sendJson(ctx.res, 409, reply.body);
        return;
      }
      if (!authorized()) {
        if (committed) { sendJson(ctx.res, 409, { error: 'authorization_revoked', committed: true }); return; }
        sendJson(ctx.res, 403, { error: 'authorization_revoked' });
        return;
      }
      sendPrivateJson(ctx.res, reply.status, reply.body, current);
    } catch {
      // telemetry-exempt: never log file paths, image bytes or CLI environment.
      if (committed) { sendJson(ctx.res, 409, { error: 'authorization_revoked', committed: true }); return; }
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      appLog('core:annex', 'warn', 'Annex chat parity write failed', { meta: { errorCode } });
      sendJson(ctx.res, 500, { error: errorCode });
    }
  }, { privateRead: true as const });
}

const handleMobileImportLocalImageRoute = chatParityWriteRoute(
  ANNEX_CHAT_PARITY_LIMITS.importLocalImageMaxBodyBytes,
  (rawAgentId, rawBody, authorized) => getAnnexChatParity().importLocalImage(rawAgentId, rawBody, authorized),
  'import_local_image_failed',
);
const handleMobileRetryHandshakeRoute = chatParityWriteRoute(
  ANNEX_CHAT_PARITY_LIMITS.retryHandshakeMaxBodyBytes,
  (rawAgentId, rawBody, authorized) => getAnnexChatParity().retryHandshake(rawAgentId, rawBody, authorized),
  'retry_handshake_failed',
);

function receivedArtifactPreviewsEnabled(): boolean {
  const settings = annexSettings.getSettings();
  return isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG) && settings.enableServer && annexSettings.networkEnabled(settings) && settings.acceptHandoffs !== false;
}
/** Paired phone reads only. No preparation/download, destination, Save, decline or actor input. */
const mobileArtifactPreviewRoute = (content: boolean) => Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (!ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
  const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration, epoch = mobileCommands.epoch;
  const pairing = humanPairings.capture(principal.fingerprint);
  const authorized = () => !!server && tlsServer === server && serverGeneration === generation && mobileCommands.epoch === epoch
    && pairing.current() && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok && reverseRequestLive(ctx.req)
    && !ctx.req.aborted && !ctx.res.destroyed && !ctx.req.socket?.destroyed;
  const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
    if (!authorized() || !receivedArtifactPreviewsEnabled()) throw new Error('artifact_preview_authorization_revoked');
  });
  ctx.assertRecoveryCurrent = current;
  let contentCurrent = current;
  try {
    current(); const query = new URL(ctx.url, 'http://localhost').searchParams;
    if ([...query.keys()].length) { sendPrivateJson(ctx.res, 400, { error: 'invalid_query' }, current); return; }
    let id: string | undefined;
    if (content) {
      try { id = decodeURIComponent(match[1]); } catch { /* telemetry-exempt: caller strings never enter errors. */ }
      if (!isArtifactId(id)) { sendPrivateJson(ctx.res, 400, { error: 'invalid_query' }, current); return; }
    }
    const host = artifactHost();
    if (content) {
      contentCurrent = combinePrivateReadAssertions(current, host.previewPublicationCurrent(id!, current, false));
      ctx.assertRecoveryCurrent = contentCurrent; contentCurrent();
      const publication = host.previewPublicationCurrent(id!, contentCurrent);
      const { data, ...metadata } = await host.readPreview(id!, contentCurrent, 'phone'); contentCurrent();
      const result = data && data.byteLength > RECEIVED_ARTIFACT_PREVIEW_LIMITS.binaryBytes ? { ...metadata, tooLarge: true }
        : { ...metadata, ...(data && { base64: Buffer.from(data).toString('base64') }) };
      ctx.assertRecoveryCurrent = combinePrivateReadAssertions(contentCurrent, publication);
      sendPrivateJson(ctx.res, 200, result, ctx.assertRecoveryCurrent);
    } else {
      const view = await host.listPreviews(current); current();
      ctx.assertRecoveryCurrent = combinePrivateReadAssertions(current, host.inboxPublicationCurrent(view, current));
      sendPrivateJson(ctx.res, 200, view, ctx.assertRecoveryCurrent);
    }
  } catch (error) {
    // telemetry-exempt: no offer name, path, bytes or native error enters diagnostics or refusal bodies.
    ctx.assertRecoveryCurrent = contentCurrent;
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (!receivedArtifactPreviewsEnabled()) { sendJson(ctx.res, 404, { error: 'artifact_unavailable' }); return; }
    if (error instanceof ZipPreviewError) { sendPrivateJson(ctx.res, 422, { error: 'zip_preview_unavailable', reason: error.reason }, contentCurrent); return; }
    if (error instanceof ZipPreviewBusyError) { sendPrivateJson(ctx.res, 429, { error: 'preview_busy' }, contentCurrent); return; }
    if (error instanceof ArtifactPreviewNotReadyError) { sendPrivateJson(ctx.res, 409, { error: 'artifact_not_ready' }, contentCurrent); return; }
    const failure = artifactFailure(error);
    sendPrivateJson(ctx.res, failure.code === 'refused' ? 404 : 503, { error: failure.code === 'refused' ? 'artifact_unavailable' : 'content_unavailable' }, contentCurrent);
  }
}, { privateRead: true as const });
const handleMobileArtifactInboxRoute = mobileArtifactPreviewRoute(false);
const handleMobileArtifactContentRoute = mobileArtifactPreviewRoute(true);

/** A sent-file reference is host/agent/session scoped, never an agent-relative basename. */
async function handleSentFileRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  const server = tlsServer, generation = serverGeneration;
  const pairing = humanPairings.capture(ctx.principal.fingerprint);
  const authorized = () => tlsServer === server && serverGeneration === generation && pairing.current()
    && ctx.reauthorize().ok && isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG);
  if (!authorized()) { sendJson(ctx.res, 403, { version: 1, status: 'refused' }); return; }
  try {
    const agentId = decodeURIComponent(match[1]), ref = decodeURIComponent(match[2]);
    const query = new URL(ctx.url, 'http://localhost').searchParams;
    if ([...query.keys()].some(key => key !== 'sessionId' && key !== 'preview') || query.getAll('sessionId').length !== 1
      || query.getAll('preview').length > 1 || query.has('preview') && query.get('preview') !== '1') {
      sendJson(ctx.res, 400, { version: 1, error: 'invalid_query' }); return;
    }
    const agent = await findMobileAgent(agentId);
    if (!authorized()) { sendJson(ctx.res, 403, { version: 1, status: 'refused' }); return; }
    if ((!agent || isDisposedAgent(agent.config)) && !trackedQuickAgents.has(agentId)) { sendJson(ctx.res, 404, { version: 1, status: 'missing' }); return; }
    const result = await readSentFile(agentId, ref, query.get('sessionId')!, query.has('preview'), authorized);
    if (!authorized()) { sendJson(ctx.res, 403, { version: 1, status: 'refused' }); return; }
    const statuses = { available: 200, missing: 404, expired: 410, changed: 409, unsupported: 415, too_large: 413, unreadable: 503, refused: 403, busy: 429 };
    sendJson(ctx.res, statuses[result.status], result);
  } catch {
    // telemetry-exempt: source paths, bytes and credentials never enter logs or telemetry.
    sendJson(ctx.res, authorized() ? 503 : 403, { version: 1, status: authorized() ? 'unreadable' : 'refused' });
  }
}

/**
 * The whole of one chat event, from the transcript (#2731), for an event a phone
 * was sent only a preview of. Pinned mTLS like `/content`, rechecked after the read.
 * Fetching a permission request records that this device has all of it, so it can approve it.
 */
async function handleMobileFullEventRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const principal = ctx.mobilePrincipal;
  if (!principal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
  const epoch = mobileCommands.epoch;
  const authorized = () => mobileCommands.epoch === epoch && stillAuthorized(ctx.principal, authorizerDeps);
  if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
  try {
    let agentId: string;
    try { agentId = decodeURIComponent(match[1]); } catch { sendJson(ctx.res, 400, { error: 'invalid_query' }); return; }
    const seq = /^\d+$/.test(match[2]) ? Number(match[2]) : NaN;
    const sessionId = new URL(ctx.url, 'http://localhost').searchParams.get('sessionId');
    if (!Number.isSafeInteger(seq) || seq < 1 || !sessionId || sessionId.length > 256) {
      sendJson(ctx.res, 400, { error: 'invalid_query' }); return;
    }
    const info = await findMobileAgent(agentId);
    if ((!info || isDisposedAgent(info.config)) && !trackedQuickAgents.has(agentId)) {
      sendJson(ctx.res, 404, { error: 'agent_not_found' }); return;
    }
    const runtime = getAgentRuntime(agentId);
    const live = runtime?.kind === 'chat' && runtime.isRunning() && runtime.getSessionId?.() === sessionId;
    // Only the blocks that can hold this seq (#4449), the same first match findFullEvent takes.
    const found = live && runtime.readTranscriptEvent ? await runtime.readTranscriptEvent(sessionId, seq)
      : live ? findFullEvent((await runtime.readTranscript()).events ?? [], sessionId, seq) : await readChatTranscriptEvent(agentId, { sessionId, eventSessionId: sessionId, seq });
    // An event the Dispatcher's group chat doesn't show isn't there for a phone either (#3043).
    const event = found ? phoneChatEvent(found) : undefined;
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (!event || event.agentId !== agentId) { sendJson(ctx.res, 404, { error: 'event_not_found' }); return; }
    const body = JSON.stringify({ version: 1, agentId, sessionId, seq, digest: fullEventDigest(event), event });
    const bytes = Buffer.byteLength(body);
    if (bytes > FULL_EVENT_MAX_BYTES) {
      sendJson(ctx.res, 413, { error: 'event_too_large', bytes, maximumBytes: FULL_EVENT_MAX_BYTES }); return;
    }
    if (event.type === 'permission_request') rememberReviewed(principal, epoch, event);
    ctx.res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': bytes, 'Cache-Control': 'no-store' });
    ctx.res.end(body);
  } catch (err) {
    // telemetry-exempt: transcript content never leaves in a log; the caller gets a bounded error.
    appLog('core:annex', 'warn', 'Mobile full event read failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'event_unavailable' });
  }
}

async function handleMobileChatSessionsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  try {
    const agentId = decodeURIComponent(match[1]);
    if (!await findMobileAgent(agentId) && !trackedQuickAgents.has(agentId)) {
      sendJson(ctx.res, 404, { error: 'agent_not_found' }); return;
    }
    sendJson(ctx.res, 200, { version: 1, epoch: mobileCommands.epoch, agentId, sessions: await listChatSessions(agentId) });
  } catch (err) {
    // telemetry-exempt: session storage errors are bounded in the API response.
    appLog('core:annex', 'warn', 'Mobile chat sessions read failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'chat_sessions_failed' });
  }
}

/** Shares the authenticated command inventory; independent of rich chat content settings. */
function handoffControlAvailable(principal: string | undefined): boolean {
  return !!principal && MOBILE_HANDOFF_COMMANDS.every(command => MOBILE_COMMAND_TYPES.includes(command));
}

function mobileHandoffReadRoute(targets: boolean) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (!ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
    const pairing = humanPairings.capture(ctx.mobilePrincipal), originalPairing = commandPairing(ctx);
    const epoch = mobileCommands.epoch, server = tlsServer, generation = serverGeneration;
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!originalPairing || !pairing.current() || commandPairing(ctx) !== originalPairing || mobileCommands.epoch !== epoch
        || tlsServer !== server || generation !== serverGeneration || !stillAuthorized(ctx.principal, authorizerDeps)
        || !ctx.reauthorize().ok || ctx.req.aborted || ctx.req.socket?.destroyed || ctx.res.destroyed || !reverseRequestLive(ctx.req)) {
        throw new MobileControlError('authorization_revoked', 403);
      }
    });
    ctx.assertRecoveryCurrent = current;
    try {
      current();
      if (!handoffControlAvailable(ctx.mobilePrincipal)) throw new MobileControlError('handoffs_unavailable', 404);
      const configGeneration = agentConfig.agentConfigGeneration();
      const readCurrent = () => {
        current();
        if (agentConfig.agentConfigGeneration() !== configGeneration) throw new MobileControlError('handoffs_changed', 409);
      };
      ctx.assertRecoveryCurrent = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, readCurrent);
      const agentId = decodeURIComponent(match[1]);
      const info = await findMobileAgent(agentId); readCurrent();
      if (!info || isDisposedAgent(info.config)) throw new MobileControlError('agent_not_found', 404);
      const query = new URL(ctx.url, 'https://localhost').searchParams;
      const data = targets ? await mobileHandoffTargets(agentId, query, readCurrent)
        : await listMobileHandoffs(agentId, info.project.id === DISPATCHER_PROJECT_ID ? undefined : info.project.id, query, readCurrent);
      readCurrent();
      const body = { version: 1, epoch, agentId, ...data };
      if (Buffer.byteLength(JSON.stringify(body)) > 2 * 1024 * 1024) throw new MobileControlError('handoffs_too_large', 413);
      sendPrivateJson(ctx.res, 200, body, readCurrent);
    } catch (error) {
      // telemetry-exempt: no store errors, task text, project paths or manifest internals.
      try { current(); } catch { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendJson(ctx.res, error instanceof MobileControlError ? error.statusCode : 503,
        { error: error instanceof MobileControlError ? error.code : 'handoffs_unavailable' });
    }
  }, { privateRead: true as const });
}
const handleMobileHandoffsRoute = mobileHandoffReadRoute(false);
const handleMobileHandoffTargetsRoute = mobileHandoffReadRoute(true);

/** A durable agent awake, or being woken from a phone; undefined while it sleeps. */
function mobileLiveState(agentId: string): 'running' | 'starting' | undefined {
  if (mobileStartingAgents.has(agentId)) return 'starting';
  return isAgentRunning(agentId) ? 'running' : undefined;
}

/** Same authenticated controller/member REST surface for desktops and phones. */
async function handleProjectManagementRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const segment = match[1];
  const projectId = segment === 'add' || segment === 'imports' ? undefined : decodeURIComponent(segment);
  const operation = segment === 'add' ? 'add' : segment === 'imports' ? (match[2] === 'cancel' ? 'cancel-import' : 'imports') : match[2] === 'reset-preview' ? 'reset-preview' : match[2] === 'reset' ? 'reset' : match[2] === 'defaults' ? (ctx.method === 'GET' ? 'defaults' : 'save-defaults') : match[2] === 'close-preview' ? 'preview' : match[2] === 'close' ? 'close' : ctx.method === 'GET' ? 'settings' : 'update';
  const run = async (body: Record<string, unknown>) => {
    try {
      const result = await manageRemoteProject(ctx.principal, operation, projectId, body, () => ctx.reauthorize().ok);
      if (!ctx.reauthorize().ok) { sendJson(ctx.res, 403, { status: 'refused', computer: os.hostname(), reason: 'authorization_revoked', message: 'This connection is no longer authorized; no operation details are available.' }); return; }
      sendJson(ctx.res, result.status === 'needs_approval' || result.status === 'queued' ? 202 : result.status === 'refused' ? 409 : 200, result);
    } catch (err) {
      // telemetry-exempt: a write may have started; never report completion without its result.
      appLog('core:annex', 'warn', 'Remote project management operation failed', { meta: { operation, ...boundedErrorMeta(err) } });
      sendJson(ctx.res, 500, { status: 'indeterminate', computer: os.hostname(), message: 'The computer could not confirm this operation. Refresh its projects before retrying.' });
    }
  };
  if (ctx.method === 'GET') await run({}); else readJsonBody(ctx, run);
}

/** The New agent page's options for one project (#2451). */
async function handleMobileCreateOptionsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  try {
    const project = await findProjectById(decodeURIComponent(match[1]));
    if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
    sendJson(ctx.res, 200, { version: 1, epoch: mobileCommands.epoch, ...await buildCreateOptions({ id: project.id, path: project.path }), quickSpawn: { contractVersion: 2 } });
  } catch (err) {
    // telemetry-exempt: settings and catalog read errors are bounded in the API response.
    appLog('core:annex', 'warn', 'Mobile create options read failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'create_options_failed' });
  }
}

/** A durable agent's editable settings and what each can be set to (#2452). */
/** Main-only scope: never serialized or derived into the opaque read handle. */
function executionPolicyOwner(fingerprint: string, epoch: string): string {
  return JSON.stringify([fingerprint.toLowerCase(), epoch, humanPairings.capture(fingerprint).key]);
}
async function handleMobileAgentSettingsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  const principal = ctx.mobilePrincipal, authority = ctx.principal, generation = serverGeneration, epoch = mobileCommands.epoch;
  const pairing = principal && humanPairings.capture(principal);
  const current = () => {
    if (!principal || !pairing || !pairing.current() || generation !== serverGeneration || epoch !== mobileCommands.epoch
      || !authority || !stillAuthorized(authority, authorizerDeps)) throw new MobileControlError('authorization_revoked', 403);
  };
  const readCurrent = () => {
    current();
    if (!ctx.reauthorize().ok || ctx.req.aborted || ctx.res.destroyed || !reverseRequestLive(ctx.req)) throw new MobileControlError('authorization_revoked', 403);
  };
  try {
    readCurrent();
    const info = await findMobileAgent(decodeURIComponent(match[1]));
    readCurrent();
    if (!info || isDisposedAgent(info.config)) { sendJson(ctx.res, 404, { error: 'agent_not_found' }); return; }
    const selected = structuredClone(info.config), project = { id: info.project.id, path: info.project.path };
    const dispatcher = project.id === DISPATCHER_PROJECT_ID;
    const [settings, options, details] = await Promise.all([
      buildAgentSettings(project, selected, mobileLiveState(selected.id), { dispatcher, policyRead: true }),
      buildAgentSettingsOptions(project.path),
      buildAgentDetails(project, selected, { dispatcher }),
    ]);
    readCurrent();
    const { executionPolicy: policyFacts, ...baseSettings } = settings;
    let expectedState: string | undefined;
    if (policyFacts) {
      try {
        expectedState = await mobileExecutionPolicies.issue(project, selected, policyFacts,
          executionPolicyOwner(principal!, epoch), current, principal!.toLowerCase());
      } catch (error) {
        // Optional edit-handle admission must not disable the existing settings read.
        // telemetry-exempt: expose neither a private handle nor admission internals.
        if (error instanceof MobileControlError && error.code === 'authorization_revoked') throw error;
      }
    }
    readCurrent();
    const capability = policyFacts && expectedState && { ...policyFacts, expectedState };
    sendJson(ctx.res, 200, { version: 1, epoch, ...baseSettings, ...(capability && { executionPolicy: capability }), options, details });
  } catch (error) {
    // telemetry-exempt: config/authority failures expose neither private handles nor raw settings.
    if (!(error instanceof MobileControlError)) {
      appLog('core:annex', 'warn', 'Mobile agent settings read failed', { meta: boundedErrorMeta(error) });
    }
    sendJson(ctx.res, error instanceof MobileControlError ? error.statusCode : 500, { error: error instanceof MobileControlError ? error.code : 'agent_settings_failed' });
  }
}

/**
 * Settings > Dispatcher (#3206): Behavior, models, identity, personality, usage and the confirmations.
 * 404 while it is off, with Forget everything's confirmation once it exists, as the desktop offers it then (#4663).
 */
async function handleMobileDispatcherSettingsRoute(ctx: AnnexRouteContext): Promise<void> {
  try {
    const settings = await buildDispatcherSettings(ctx.mobilePrincipal);
    if (!settings) {
      const forget = await buildForgetConfirmation(ctx.mobilePrincipal);
      sendJson(ctx.res, 404, { error: 'dispatcher_off', ...(forget && { forgetEverything: forget }) });
      return;
    }
    sendJson(ctx.res, 200, { version: 1, epoch: mobileCommands.epoch, ...settings });
  } catch (err) {
    // telemetry-exempt: read errors are bounded in the API response, and logged here.
    appLog('core:annex', 'warn', 'Dispatcher settings read failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
    sendJson(ctx.res, 500, { error: 'dispatcher_settings_failed' });
  }
}

/** Helper presets, app-wide or for an agent's or project's Auto setting (#2671). No filter returns every label family too. */
async function handleMobileHelperRoutingRoute(ctx: AnnexRouteContext): Promise<void> {
  try {
    const query = new URL(ctx.req.url ?? '', 'http://annex').searchParams;
    const refreshValues = query.getAll('refresh');
    if (refreshValues.length > 1 || (refreshValues.length === 1 && refreshValues[0] !== 'true' && refreshValues[0] !== 'false')) {
      sendJson(ctx.res, 400, { error: 'invalid_query' });
      return;
    }
    const refresh = refreshValues.length === 1 ? refreshValues[0] === 'true' : undefined;
    const agentId = query.get('agentId') ?? undefined;
    const projectId = query.get('projectId') ?? undefined;
    const agent = agentId ? await findMobileAgent(agentId) : undefined;
    if (agentId && !agent && !isDisabledDispatcherId(agentId)) { sendJson(ctx.res, 404, { error: 'agent_not_found' }); return; }
    const project = projectId && !isDispatcherProjectId(projectId) ? await findProjectById(projectId) : undefined;
    if (projectId && !project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
    // The Dispatcher's folder has no project of its own, and it can't use presets.
    const routingProject = project ?? (agentId && activeDispatcher(agentId) ? undefined : agent?.project);
    const settings = await mobileHelperRouting({ projectPath: routingProject?.path, agentId, agent, refresh });
    sendJson(ctx.res, 200, { version: 1, epoch: mobileCommands.epoch, ...settings });
  } catch (err) {
    // telemetry-exempt: read errors are bounded in the API response, and logged here.
    appLog('core:annex', 'warn', 'Helper presets read failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
    sendJson(ctx.res, 500, { error: 'helper_routing_failed' });
  }
}

/**
 * Where a device's grant requests can come from (#3205): the registered projects, and the Dispatcher's folders when
 * desktop Needs you shows it (on, or still running), on the agent you talk to, as the sidebar shows them.
 */

/** This machine, as snapshots and addresses name it (#3063). */
function thisMachine(): { machine?: { fingerprint: string; name: string } } {
  const identity = annexIdentity.getIdentity();
  if (!identity) return {};
  const settings = annexSettings.getSettings();
  return { machine: { fingerprint: identity.fingerprint.toLowerCase(), name: settings.alias || settings.deviceName || 'Clubhouse' } };
}

/**
 * A command's agent may be named with its machine (`<agentId>@<machine>`, #3063).
 * This machine's becomes the bare id; another machine's is refused, naming it,
 * so the phone sends the command there.
 */
function localizeCommandAgent<T extends MobileCommand>(command: T): T {
  if (!('agentId' in command) || typeof command.agentId !== 'string') return command;
  const address = parseAgentAddress(command.agentId);
  const route = routeOf(address, annexIdentity.getIdentity()?.fingerprint);
  if ('machine' in route) {
    throw new MobileControlError('wrong_machine', 409, 'rejected', 'That agent is on another machine. Send this to that machine.', { machine: route.machine });
  }
  return address.agentId === command.agentId ? command : { ...command, agentId: address.agentId } as T;
}

async function runMobileCommand(input: MobileCommand, assertAuthorized: () => void, principal: string, features: readonly string[] = [], patchCaller?: HumanPatchReviewCaller, stillAllowed?: () => void): Promise<unknown> {
  assertAuthorized();
  if (input.type === DELETE_PATCH_COMMAND) {
    if (!patchCaller) throw new MobileControlError('authorization_revoked', 403);
    patchCaller.current();
    if (!deletePatchExecutorEnabled() || !annexControl.peerAgreedFeature(principal, DELETE_PATCH_EXECUTOR_FEATURE as Parameters<typeof annexControl.peerAgreedFeature>[1])) throw new MobileControlError('delete_patch_executor_unavailable');
    if (!features.includes(DELETE_PATCH_VIEWER_FEATURE)) throw new MobileControlError('delete_patch_viewer_update_required');
    try {
      return await new DeletePatchReceiptDispatcher({ host: hostDeletePatchCommands(() => mobileCommands.epoch), epoch: () => mobileCommands.epoch, enabled: deletePatchExecutorEnabled })
        .submit(patchCaller, input, features, assertAuthorized);
    } catch (error) {
      if (error instanceof DeletePatchReceiptError) throw new MobileControlError(error.code, error.status);
      throw error;
    }
  }
  if (input.type === 'group.create') return runMobileGroupCreate({ name: input.name, scope: input.scope, ...(input.membership && { membership: input.membership }) }, assertAuthorized);
  const command = localizeCommandAgent(input);
  if (command.type === 'dispatcher.restart') {
    const { startDispatcherFresh } = await import('./dispatcher/dispatcher-clear-chat');
    assertAuthorized();
    try { return await startDispatcherFresh(command.scope, { assertAuthorized }); }
    catch (error) { throw new MobileControlError('restart_failed', 409, 'failed', error instanceof Error ? error.message : 'Dispatcher restart failed.'); }
  }
  if (command.type === 'agent.restart') {
    const info = await findMobileAgent(command.agentId);
    if (!info || isDisposedAgent(info.config)) throw new MobileControlError('agent_not_found', 404);
    assertAuthorized();
    const { restartManagedAgent } = await import('./managed-agents');
    try { return await restartManagedAgent(info.project.path, command.agentId, {
      fresh: command.fresh, whenTurnEnds: command.whenTurnEnds,
      authorize: async () => { assertAuthorized(); return assertAuthorized; },
    }); } catch (error) { throw new MobileControlError('restart_failed', 409, 'failed', error instanceof Error ? error.message : 'Managed restart failed.'); }
  }
  if (command.type === 'app.update.check') return checkAppUpdate();
  if (command.type === 'app.update.request') return requestAppUpdate(assertAuthorized);
  if (command.type === 'app.update.cancel') return cancelAppUpdate(command.requestId);
  if (command.type === 'handoff.offer' || command.type === 'handoff.respond' || command.type === 'handoff.cancel') return runMobileHandoff(command, assertAuthorized, JSON.stringify([mobileCommands.epoch, principal, humanPairings.capture(principal).key]));
  if (command.type === 'helperRouting.update') return runHelperRoutingUpdate(command, assertAuthorized, findProjectById);
  if (command.type === 'dispatcher.setEnabled') {
    // onDispatcherChanged broadcasts dispatcher:changed and refreshes the snapshot.
    return setDispatcherEnabledFromPhone(command.enabled, assertAuthorized);
  }
  // Settings > Dispatcher (#3206). Its state broadcasts refresh the snapshot and the desktop's page.
  if (command.type === 'dispatcher.update') return updateDispatcherFromPhone(command, principal, assertAuthorized);
  if (command.type === 'dispatcher.setModels') return setDispatcherModelsFromPhone(command, principal, assertAuthorized);
  if (command.type === 'dispatcher.clearChat') return clearDispatcherChatFromPhone(command.expectedState, principal, assertAuthorized);
  if (command.type === 'dispatcher.forgetEverything') return forgetDispatcherFromPhone(command.expectedState, principal, assertAuthorized);
  // The Dispatcher is in no project (#2533): nothing is created, pinned or listed under its id.
  if ('projectId' in command && isDispatcherProjectId(command.projectId)) {
    throw new MobileControlError('dispatcher_locked', 409, 'rejected', 'The Dispatcher is in no project.');
  }
  if ('agentId' in command) assertDispatcherCommand(command.type, command.agentId);
  if ('sessionId' in command) {
    const info = await findMobileAgent(command.agentId);
    if ((!info || isDisposedAgent(info.config)) && !trackedQuickAgents.has(command.agentId)) throw new MobileControlError('agent_not_found', 404);
    const runtime = getAgentRuntime(command.agentId);
    const assertLocalTarget = localQuickTargetCheck(command.agentId);
    return executeChatCommand(command, runtime, async () => !await isRevertRunning(command.agentId), () => {
      assertAuthorized();
      assertLocalTarget();
      if (getAgentRuntime(command.agentId) !== runtime) throw new MobileControlError('session_mismatch');
    }, (ids, caps) => mobileAttachments.resolveFor(principal, command.agentId, ids, caps),
    (request, quoted) => wasReviewed(principal, mobileCommands.epoch, request, quoted), stillAllowed,
    () => isDispatcherChatLockedByVoice(command.agentId));
  }
  if (command.type === 'project.setPinned' || command.type === 'project.setInactive') {
    const project = await findProjectById(command.projectId);
    if (!project) throw new MobileControlError('project_not_found', 404);
    // Until a desktop window has moved its saved pins into main, a change here would replace them.
    if (!isProjectStateReady()) throw new MobileControlError('project_state_unavailable');
    assertAuthorized();
    // The desktop's rules: a pinned project can't be marked inactive (unpin first); marking active is activity now.
    if (command.type === 'project.setInactive' && command.inactive && getProjectState().pinnedProjectIds.includes(project.id)) {
      throw new MobileControlError('project_pinned');
    }
    const changed = applyProjectStateChange(command.type === 'project.setPinned'
      ? { type: 'setPinned', projectId: project.id, pinned: command.pinned }
      : { type: 'setInactive', projectId: project.id, inactive: command.inactive, at: Date.now() });
    // A change refreshes the snapshot through onProjectStateChange; a no-op still confirms the state.
    if (!changed) broadcastSnapshotRefresh();
    const durables = (await agentConfig.listDurable(project.path)).filter((d) => !isDisposedAgent(d) && !d.controllerHelper);
    const running = durables.some((d) => isAgentRunning(d.id))
      || [...trackedQuickAgents.values()].some((qa) => qa.projectId === project.id && qa.status === 'running');
    return { projectId: project.id, ...projectStateEntry(project.id, running ? new Set([project.id]) : new Set()) };
  }
  if (command.type === 'quick.dismiss' || command.type === 'quick.clear') {
    const project = await findProjectById(command.projectId);
    if (!project) throw new MobileControlError('project_not_found', 404);
    // Until a desktop window has moved its saved list into main, a change here would replace it.
    if (!isFinishedQuickAgentsReady()) throw new MobileControlError('finished_quick_agents_unavailable');
    assertAuthorized();
    const changed = applyFinishedQuickAgentChange(command.type === 'quick.dismiss'
      ? { type: 'dismiss', projectId: project.id, agentId: command.agentId }
      : { type: 'clear', projectId: project.id });
    // A change refreshes the snapshot through onFinishedQuickAgentsChange; a no-op still confirms the list.
    if (!changed) broadcastSnapshotRefresh();
    return { projectId: project.id, finishedQuickAgents: finishedQuickAgentList(project.id) };
  }
  if (command.type === 'agent.spawn') {
    // A human quick run may use a registered parent's defaults/worktree, but
    // neither an arbitrary cwd nor that parent's model authority is delegated.
    const projectGeneration = projectStore.projectRegistryMutationState().generation;
    const configGeneration = agentConfig.agentConfigGeneration();
    const trust = () => { const peer = principal && findPairedPeer(principal); return peer && JSON.stringify([annexPeers.trustOf(peer), peer.kind]); };
    const originalTrust = trust();
    let targetCurrent = () => true, accessCurrent = () => true;
    let starting: { cancelled: boolean } | undefined;
    const current = () => {
      assertAuthorized();
      const registry = projectStore.projectRegistryMutationState();
      if (principal && (!originalTrust || trust() !== originalTrust)) throw new MobileControlError('authorization_revoked', 403);
      if (registry.pending || registry.generation !== projectGeneration || agentConfig.agentConfigGeneration() !== configGeneration || !targetCurrent() || !accessCurrent()) throw new MobileControlError('selection_changed', 409);
      if (starting?.cancelled) throw new MobileControlError('start_cancelled', 409, 'failed');
    };
    current();
    const registered = await projectStore.peekProjectsChecked({ strict: true });
    current();
    if (!registered.readable) throw new MobileControlError('project_unavailable', 503);
    const project = registered.projects.find(project => project.id === command.projectId);
    if (!project) throw new MobileControlError('project_not_found', 404);
    const projectWitness = captureReadOnlyProjectWitness(project);
    targetCurrent = projectWitness.current;
    let parent: Awaited<ReturnType<typeof resolveAgentConfigTarget>> | undefined;
    if (command.parentAgentId !== undefined) {
      try { parent = await resolveAgentConfigTarget(command.parentAgentId, project.path, { strict: true }); }
      catch { throw new MobileControlError('parent_not_found', 404); /* telemetry-exempt: no other project/agent details in a refused selection. */ }
      current();
      if (parent.agent.id !== command.parentAgentId || parent.project.id !== project.id || parent.project.path !== project.path || isDisposedAgent(parent.agent)) throw new MobileControlError('parent_not_found', 404);
      const parentWitness = captureReadOnlyAgentTargetWitness(parent);
      targetCurrent = () => projectWitness.current() && parentWitness.current();
    }
    const provider = await resolveOrchestrator(project.path, command.orchestrator ?? parent?.agent.orchestrator ?? project.orchestrator);
    current();
    const orchestrator = provider.id;
    const defaults = parent?.agent.quickAgentDefaults;
    const hostDefault = getDefaultAccess();
    const parentSetsAccess = defaults && (isAccessLevel(defaults.access) || defaults.freeAgentMode !== undefined);
    const access = provider.getCapabilities().permissions !== true ? 'ask'
      : command.access ?? (parentSetsAccess ? quickAgentAccess(parent!.agent, project.path) : hostDefault);
    if (command.access !== undefined && (!accessLevelsFor(orchestrator).includes(command.access) || access !== command.access)) throw new MobileControlError('access_unavailable', 409);
    if (command.access === undefined && !parentSetsAccess) accessCurrent = () => getDefaultAccess() === hostDefault;
    const cwd = parent?.agent.worktreePath || project.path;
    const model = command.model && command.model !== 'default' ? command.model : defaults?.defaultModel || command.model;
    current();
    const id = generateQuickAgentId(), name = generateQuickName();
    const tracked: TrackedQuickAgent = { id, name, kind: 'quick', status: 'starting', prompt: command.prompt,
      model: model ?? null, orchestrator, freeAgentMode: legacyFreeAgentMode(access), parentAgentId: parent?.agent.id ?? null, projectId: project.id, spawnedAt: Date.now() };
    setTrackedQuickAgent(id, tracked);
    broadcastAndBuffer('agent:spawned', quickAgentWireFields(tracked));
    starting = { cancelled: false };
    mobileStartingAgents.set(id, starting);
    try {
      await spawnAgent({ agentId: id, projectPath: project.path, cwd, kind: 'quick', name,
        mission: command.prompt, model, orchestrator, access, freeAgentMode: legacyFreeAgentMode(access), interactive: true,
        ...(parent && { parentAgentId: parent.agent.id, systemPrompt: defaults?.systemPrompt }),
        quickOwner: { kind: 'user' }, chain: [], beforeCreate: current });
      if (starting.cancelled) {
        await killAgent(id, project.path, orchestrator);
        throw new MobileControlError('start_cancelled', 409, 'failed');
      }
      tracked.status = isAgentRunning(id) ? 'running' : 'sleeping';
      broadcastToAllWindows(IPC.ANNEX.AGENT_SPAWNED, { ...quickAgentWireFields(tracked), headless: getAgentExecutionMode(id) === 'headless' });
      broadcastSnapshotRefresh();
      return { agentId: id, name, state: tracked.status, executionMode: getAgentExecutionMode(id) };
    } catch (err) {
      untrackQuickAgent(id);
      broadcastSnapshotRefresh();
      throw err;
    } finally { finishMobileStart(id, starting); }
  }
  if (command.type === 'agent.create') {
    const project = await findProjectById(command.projectId);
    if (!project) throw new MobileControlError('project_not_found', 404);
    assertAuthorized();
    const created = await createMobileAgent({ id: project.id, path: project.path }, command, assertAuthorized);
    broadcastSnapshotRefresh();
    return created;
  }
  if (command.type === 'agent.providerPreview' || command.type === 'agent.providerChange') {
    const durable = await findMobileAgent(command.agentId);
    if (!durable || isDisposedAgent(durable.config)) throw new MobileControlError('agent_not_found', 404);
    const actor = { key: command.contractVersion === 2 ? `phone:provider-control-v2:${command.epoch}:${principal}` : `phone:${principal}`, assertAuthorized, assertCommitAuthorized: assertAuthorized };
    const selection = { contractVersion: command.contractVersion, model: command.model, effort: command.effort };
    const result = command.type === 'agent.providerPreview'
      ? await previewAgentProvider(durable.project.path, command.agentId, command.provider, actor, undefined, selection)
      : await changeAgentProvider(durable.project.path, command.agentId, command.provider, command.expectedState, actor, selection);
    if (command.type === 'agent.providerChange') {
      broadcastToAllWindows(IPC.WINDOW.REQUEST_DURABLE_RELOAD, durable.project.id);
      broadcastSnapshotRefresh();
    }
    return result;
  }
  if (command.type === 'agent.update') {
    const durable = await findMobileAgent(command.agentId);
    if (!durable || isDisposedAgent(durable.config)) throw new MobileControlError('agent_not_found', 404);
    assertAuthorized();
    // Settings > Dispatcher's rules for the Dispatcher, the Settings card's for every other agent.
    const updateAgent = durable.project.id === DISPATCHER_PROJECT_ID ? updateMobileDispatcher : updateMobileAgent;
    const policy = namesExecutionPolicy(command) ? mobileExecutionPolicies.take(command.expectedState, durable.project, durable.config, executionPolicyOwner(principal, command.epoch)) : undefined;
    let updated: Awaited<ReturnType<typeof updateMobileAgent>>;
    try {
      updated = await updateAgent({ id: durable.project.id, path: durable.project.path }, durable.config, command,
        { live: mobileLiveState(command.agentId), assertAuthorized, ...(policy && { policy, liveState: () => mobileLiveState(command.agentId) }) });
    } finally { await policy?.release(); }
    if (policy) { assertAuthorized(); policy.assertAuthorized(); }
    // The desktop's agent list reads names and colours once; tell it what the phone changed.
    const { settings } = updated;
    const update: AnnexAgentUpdate = { agentId: updated.agentId, name: settings.name.value, color: settings.color.value, emoji: settings.emoji.value,
      model: settings.model.value === 'default' ? null : settings.model.value, orchestrator: settings.orchestrator.value,
      freeAgentMode: settings.freeAgentMode.value, access: settings.access.value };
    broadcastToAllWindows(IPC.ANNEX.AGENT_UPDATED, update);
    broadcastSnapshotRefresh();
    return updated;
  }
  if (command.type === 'grant.answer') {
    // The request's events and a fresh snapshot follow from the store.
    return runGrantCommand(command, grantRequestPlaces(await projectStore.list()), { assertAuthorized, viewer: principal, features });
  }
  if (command.type === 'helper.approve' || command.type === 'helper.decline') {
    const result = await runHelperCommand(command, { assertAuthorized, reloadProject: (projectPath) => {
      // The desktop's rail drops the disposed helper, as after its own dispose dialog.
      void Promise.resolve(projectStore.list()).then((projects) => {
        const project = projects.find((p) => path.resolve(p.path) === path.resolve(projectPath));
        if (project) broadcastToAllWindows(IPC.WINDOW.REQUEST_DURABLE_RELOAD, project.id);
      }).catch(() => { /* telemetry-exempt: the rail catches up on its next load */ });
    } });
    broadcastSnapshotRefresh();
    return result;
  }
  const info = await findMobileAgent(command.agentId);
  const quick = trackedQuickAgents.get(command.agentId);
  const assertLocalTarget = localQuickTargetCheck(command.agentId);
  const project = info?.project ?? (quick ? await findProjectById(quick.projectId) : undefined);
  if (!project || (info && isDisposedAgent(info.config))) throw new MobileControlError('agent_not_found', 404);
  assertAuthorized();
  assertLocalTarget();
  if (command.type === 'agent.stop') {
    const starting = mobileStartingAgents.get(command.agentId);
    if (starting) starting.cancelled = true;
    if (command.waitForStopped) {
      return withAgentTransition(command.agentId, async () => {
        assertAuthorized();
        assertLocalTarget();
        await stopAgentForAnnex(command.agentId, project.path, info?.config.orchestrator);
        if (!(await waitForAgentStopped(command.agentId))) throw new MobileControlError('agent_stopping');
        await persistGuidedSessionCapture(project.path, command.agentId);
        assertAuthorized();
        broadcastSnapshotRefresh();
        return { agentId: command.agentId, stopRequested: true, state: 'sleeping', stopped: true };
      });
    }
    await killAgent(command.agentId, project.path, info?.config.orchestrator);
    broadcastSnapshotRefresh();
    return { agentId: command.agentId, stopRequested: true };
  }
  if (!info) throw new MobileControlError('agent_not_found', 404);
  if (command.type === 'agent.start' && command.contractVersion === 2) assertManagedProviderPlatform();
  if (isAgentRunning(command.agentId) || mobileStartingAgents.has(command.agentId)) throw new MobileControlError('agent_already_running');
  const start = async () => {
  const starting = { cancelled: false };
  mobileStartingAgents.set(command.agentId, starting);
  let verifiedNextWake: ReturnType<typeof providerNextWake> | null = null;
  let createdIdentity: string | undefined;
  let createdAt: string | undefined;
  let selectedForStart: string | null = null;
  const startReceipt = (completed: boolean) => {
    let running: boolean | null = null;
    let sameCreatedRuntime = false;
    let appSessionId: string | undefined;
    let nativeProviderSessionId: string | undefined;
    try {
      running = isAgentRunning(command.agentId);
      sameCreatedRuntime = !!createdIdentity && ptyManager.processIdentity(command.agentId) === createdIdentity;
      const runtime = sameCreatedRuntime ? getAgentRuntime(command.agentId) : undefined;
      appSessionId = runtime?.getSessionId?.(); nativeProviderSessionId = runtime?.getNativeSessionId?.();
    } catch { /* telemetry-exempt: observation failure stays unknown, never erases immutable creation evidence. */ }
    return providerStartReceipt({ agentId: command.agentId, commandId: command.commandId, hostEpoch: command.epoch,
      configured: verifiedNextWake, completed, created: !!createdIdentity, selectedProvider: selectedForStart,
      running, sameCreatedRuntime, appSessionId, nativeProviderSessionId, createdAt, observedAt: new Date(Date.now()).toISOString() });
  };
  try {
    const v2 = command.contractVersion === 2;
    const admission = v2 ? await verifyProviderStartPreview(project.path, command.agentId, command.expectedProvider!, command.expectedState!, command.expectedNextWake!,
      { key: `phone:provider-control-v2:${command.epoch}:${principal}`, assertAuthorized, assertCommitAuthorized: assertAuthorized })
      : null;
    const config = admission ? admission.config : command.expectedProvider !== undefined ? await agentConfig.getDurableConfig(project.path, command.agentId, { forLaunch: true }) : info.config;
    if (!config || isDisposedAgent(config)) throw new MobileControlError('agent_not_found', 404);
    if (command.expectedProvider !== undefined) {
      if (command.resume && hasSessionCaptureFailure(command.agentId)) throw new MobileControlError('session_capture_failed');
      const provider = await resolveOrchestrator(project.path, config.orchestrator);
      if (provider.id !== command.expectedProvider) throw new MobileControlError('stale_state');
      if (command.resume && (!command.expectedSessionId || command.expectedSessionId !== config.lastSessionId
        || config.sessionHistory?.find((entry) => entry.sessionId === command.expectedSessionId)?.orchestrator !== provider.id)) {
        throw new MobileControlError('resume_unverified');
      }
      assertAuthorized();
    }
    if (v2) { verifiedNextWake = providerNextWake(config, command.expectedProvider!); selectedForStart = command.expectedProvider!; }
    const resume = command.resume === true && !!config.lastSessionId;
    await spawnAgent({ agentId: config.id, projectPath: project.path, cwd: config.worktreePath || project.path,
      kind: 'durable', mission: command.message, model: config.model, orchestrator: config.orchestrator,
      freeAgentMode: config.freeAgentMode, resume, strictResume: command.expectedProvider !== undefined && resume, sessionId: resume ? config.lastSessionId : undefined,
      ...(v2 && { strictManagedDelivery: true, beforeCreate: () => { assertAuthorized(); admission!.assertBeforeCreate(); }, onRuntimeCreated: (identity: string) => { createdIdentity = identity; createdAt = new Date(Date.now()).toISOString(); } }) });
    if (starting.cancelled) {
      await killAgent(command.agentId, project.path, config.orchestrator);
      throw new MobileControlError('start_cancelled', 409, 'failed');
    }
    noteAgentActivity(config.id);
    broadcastAndBuffer('agent:woken', { agentId: config.id, source: 'annex-mobile' });
    broadcastSnapshotRefresh();
    return { agentId: config.id, executionMode: getAgentExecutionMode(config.id), ...(v2 && { contract: startReceipt(true) }) };
  } catch (err) {
    if (!createdIdentity && err instanceof MobileControlError && err.code === 'managed_platform_unsupported') throw err;
    if (command.contractVersion === 2) {
      const code = err instanceof MobileControlError ? err.code : createdIdentity ? 'start_post_create_failed' : 'start_failed';
      throw new MobileControlError(code, err instanceof MobileControlError ? err.statusCode : 409, createdIdentity ? 'failed' : 'rejected', undefined, { contract: startReceipt(false) });
    }
    throw err;
  } finally { finishMobileStart(command.agentId, starting); }
  };
  return command.expectedProvider !== undefined ? withAgentTransition(command.agentId, start) : start();
}

/**
 * Refuses a command body over the limit. It can't be parsed, so the answer has
 * no commandId and no receipt is kept.
 */
function refuseOversizedMobileCommand(req: http.IncomingMessage, res: http.ServerResponse): void {
  const response = mobileCommands.reject('too_large', 413);
  logRefusedMobileCommand(response);
  sendJsonAndDrain(req, res, response.statusCode, response.body);
}

/** Both direct and reverse reads must still belong to the same authorized pairing. */
function commandPairing(ctx: AnnexRouteContext): string | undefined {
  const auth = reauthorize(ctx.principal, authorizerDeps);
  if (isRefusal(auth)) return undefined;
  return JSON.stringify([auth.principal.pin, auth.peer.pairingId ?? auth.peer.pairedAt, auth.principal.role]);
}

/** Snapshot-independent update recovery, using the same pinned human authority and app approval placement. */
async function handleUpdateRecoveryRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  if (!ctx.reauthorize().ok || !ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
  const machine = thisMachine().machine;
  if (!machine) { sendJson(ctx.res, 503, { error: 'identity_unavailable' }); return; }
  const places: GrantRequestPlaces = { projects: [], app: { projectId: '__app__', agentId: '__app__' }, dispatcher: null };
  const rows = buildMobileGrantRequests(places);
  const row = rows.find((r) => r.update && r.projectId === '__app__' && !r.origin);
  const payload: UpdateRecovery = {
    version: 1, epoch: mobileCommands.epoch, machine, snapshotVersions: SNAPSHOT_VERSIONS,
    update: getAppUpdateStatus(),
    approval: row?.update ? { requestId: row.requestId, version: row.update.version, ...summarizeUpdateRecoveryAgents(row.update.workingAgents), expiresAt: row.expiresAt, answers: row.answers } : null,
  };
  sendJson(ctx.res, 200, payload);
}

async function handleMobileCommandReceiptRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  const query = new URL(ctx.req.url ?? '/', 'https://localhost').searchParams;
  if (query.getAll('epoch').length !== 1 || query.getAll('commandId').length !== 1) {
    sendJson(ctx.res, 400, { error: 'invalid_receipt' }); return;
  }
  const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
  const lifetime = humanPairings.capture(principal.fingerprint);
  const current = () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !lifetime.current() || !stillAuthorized(principal, authorizerDeps) || !ctx.reauthorize().ok || !reverseRequestLive(ctx.req)) throw new Error('authorization_revoked');
  };
  const pairing = commandPairing(ctx);
  const response = mobileCommands.lookup(pairing ? ctx.mobilePrincipal : undefined, query.get('epoch'), query.get('commandId'), pairing, ctx.mobilePrincipal ? humanPairings.capture(ctx.mobilePrincipal).key : undefined);
  ctx.assertRecoveryCurrent = current;
  try { current(); sendPrivateJson(ctx.res, response.statusCode, response.body, current); }
  catch { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); }
}

/** Host-derived menu eligibility and turn state, with no mutation. */
async function handleManagedRemoteRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const pairing = commandPairing(ctx);
  const assertAuthorized = () => {
    if (!pairing || commandPairing(ctx) !== pairing || !ctx.reauthorize().ok) throw new Error('Authorization changed.');
  };
  let restartInspection = false;
  try {
    const input = JSON.parse((await readCappedBody(ctx.req, 4096)).toString());
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((k) => !['operation'].includes(k))
      || !['status', 'working', 'restart-status'].includes(input.operation)) throw new Error('Invalid managed request.');
    restartInspection = input.operation === 'restart-status';
    assertAuthorized();
    const id = decodeURIComponent(new URL(ctx.url, 'https://localhost').pathname.split('/')[4]);
    const info = await findMobileAgent(id);
    if (!info || isDisposedAgent(info.config)) throw new Error('Agent no longer exists.');
    const managed = await import('./managed-agents');
    const value = input.operation === 'restart-status'
      ? await (await import('./managed-agents/restart-status')).readRestartStatus(info.project.path, id)
      : input.operation === 'status' ? await managed.statusFor(info.project.path, id) : await managed.isAgentWorking(id);
    assertAuthorized();
    sendJson(ctx.res, 200, { ok: true, value });
  } catch (error) {
    sendJson(ctx.res, 200, { ok: false, code: 'failed', message: restartInspection ? 'Restart status is unavailable. No lifecycle action was taken.' : error instanceof Error ? error.message : 'Managed operation failed.' });
  }
}

/** Room for 2,000 ids of 256 characters. */
const MANAGED_STATUS_BATCH_MAX_BYTES = 524_288;

/** The ids a batched status request names, or null for a body of any other shape. */
function managedStatusBatchIds(raw: string): string[] | null {
  const input: unknown = parseJsonBody(raw);
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => key !== 'agentIds')) return null;
  const ids: unknown = (input as { agentIds?: unknown }).agentIds;
  if (!Array.isArray(ids) || ids.length > 2000) return null;
  return ids.every((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 256) ? ids : null;
}

/** The managed route's `status` for many agents (#5545): one answer per id, in order, behind the same checks. */
async function handleManagedStatusBatchRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const pairing = commandPairing(ctx);
  const assertAuthorized = () => {
    if (!pairing || commandPairing(ctx) !== pairing || !ctx.reauthorize().ok) throw new Error('Authorization changed.');
  };
  try {
    const agentIds = managedStatusBatchIds((await readCappedBody(ctx.req, MANAGED_STATUS_BATCH_MAX_BYTES)).toString());
    if (!agentIds) { sendJson(ctx.res, 400, { ok: false, code: 'failed', message: 'Invalid managed status batch request.' }); return; }
    assertAuthorized();
    const managed = await import('./managed-agents');
    const heads = managed.statusBatchHeads();
    const results = await Promise.all(agentIds.map(async (id) => {
      try {
        const info = await findMobileAgent(id);
        if (!info || isDisposedAgent(info.config)) return { ok: false as const, code: 'failed' as const, message: 'Agent no longer exists.' };
        return { ok: true as const, value: await managed.statusFor(info.project.path, id, heads) };
      } catch (error) {
        // telemetry-exempt: this agent's own answer carries the failure, as the single-agent route's does.
        return { ok: false as const, code: 'failed' as const, message: error instanceof Error ? error.message : 'Managed operation failed.' };
      }
    }));
    assertAuthorized();
    sendJson(ctx.res, 200, { ok: true, results });
  } catch (error) {
    if (isBodyTooLarge(error)) { refuseOversizedBody(ctx.req, ctx.res, MANAGED_STATUS_BATCH_MAX_BYTES); return; }
    // telemetry-exempt: the asking computer gets the failure, as from the single-agent route.
    sendJson(ctx.res, 200, { ok: false, code: 'failed', message: error instanceof Error ? error.message : 'Managed operation failed.' });
  }
}

async function handleMobileCommandRoute(ctx: AnnexRouteContext, dedicatedPatch = false): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  const versions = new URL(ctx.url, 'https://localhost').searchParams.getAll('receiptVersion');
  const pairing = commandPairing(ctx);
  // Mobile requires pinned mTLS even on the legacy HTTP fallback listener.
  if (!ctx.mobilePrincipal) {
    const response = mobileCommands.reject('client_certificate_required', 403);
    sendJson(ctx.res, response.statusCode, response.body); return;
  }
  // Capture before reading the body; a renewed equal-scalar pairing is a new authority.
  const originalHumanPairing = humanPairings.capture(ctx.mobilePrincipal);
  const commandServer = tlsServer, commandGeneration = serverGeneration;
  const patchHost = dedicatedPatch ? annexIdentity.getPublicIdentity()?.fingerprint ?? '' : '';
  const patchOwner = dedicatedPatch ? deletePatchOwnerAuthority({ ...ctx.principal }, originalHumanPairing, patchHost) : undefined;
  const patchPublication = dedicatedPatch ? deletePatchReadPublication(patchOwner!, artifactRequestAuthority(ctx.req, ctx.reauthorize, patchHost)) : undefined;
  const reply = (status: number, body: unknown) => {
    if (dedicatedPatch) {
      ctx.res.setHeader('Cache-Control', 'no-store'); ctx.assertRecoveryCurrent = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, patchPublication);
      sendPrivateJson(ctx.res, status, body, ctx.assertRecoveryCurrent);
    } else sendJson(ctx.res, status, body);
  };
  if (dedicatedPatch && (versions.length !== 1 || versions[0] !== '1')) {
    const denied = mobileCommands.reject('invalid_command', 400); ctx.req.resume(); reply(denied.statusCode, denied.body); return;
  }
  try {
    const input: unknown = JSON.parse((await readCappedBody(ctx.req, dedicatedPatch ? DELETE_PATCH_COMMAND_MAX_BYTES : MAX_BODY_SIZE)).toString());
    if (!!input && typeof input === 'object' && (input as MobileCommand).type === 'group.create') ctx.res.setHeader('Cache-Control', 'no-store');
    const deletePatch = !!input && typeof input === 'object' && (input as MobileCommand).type === DELETE_PATCH_COMMAND;
    // Refuse before execute/lookup, including an ID already reserved on the dedicated route. No generic result replay.
    if (deletePatch && !dedicatedPatch) { const denied = mobileCommands.reject('invalid_command', 400); reply(denied.statusCode, denied.body); return; }
    if (dedicatedPatch && !deletePatch) { const denied = mobileCommands.reject('invalid_command', 400); reply(denied.statusCode, denied.body); return; }
    const quickV2 = !!input && typeof input === 'object' && (input as MobileCommand).type === 'agent.spawn' && (input as { contractVersion?: unknown }).contractVersion === 2;
    const policyUpdate = !!input && typeof input === 'object' && (input as MobileCommand).type === 'agent.update' && namesExecutionPolicy(input as import('../../shared/mobile-control').MobileAgentUpdate);
    const handoff = !!input && typeof input === 'object' && typeof (input as MobileCommand).type === 'string' && (input as MobileCommand).type.startsWith('handoff.');
    const groupCreate = !!input && typeof input === 'object' && (input as MobileCommand).type === 'group.create';
    const originalLifetime = quickV2 || policyUpdate || deletePatch || handoff || groupCreate;
    // A peer can be revoked while its body is streaming; recheck before execution.
    const peer = findPairedPeer(ctx.mobilePrincipal);
    const principal = ctx.reauthorize().ok && pairing && commandPairing(ctx) === pairing ? ctx.mobilePrincipal : undefined;
    const epoch = mobileCommands.epoch;
    // Checked against the pairing only, not the socket: a phone dropping mid-command (no peer certificate once
    // closed) must not leave a cached refusal for its commandId.
    const assertAuthorized = () => {
      if (mobileCommands.epoch !== epoch || !principal || commandPairing(ctx) !== pairing || originalLifetime && !originalHumanPairing.current()
        || handoff && (tlsServer !== commandServer || serverGeneration !== commandGeneration || !stillAuthorized(ctx.principal, authorizerDeps) || !ctx.reauthorize().ok)) {
        throw new MobileControlError('authorization_revoked', 403);
      }
    };
    if (dedicatedPatch) {
      try { patchOwner!(); assertAuthorized(); }
      catch { const denied = mobileCommands.reject('authorization_revoked', 403); reply(denied.statusCode, denied.body); return; } // telemetry-exempt: pre-body original authority retired before ledger admission.
    }
    const patchCaller = dedicatedPatch ? { owner: { host: patchHost, requester: ctx.mobilePrincipal, pairing: originalHumanPairing.key! }, current: patchOwner! } : undefined;
    const response = await mobileCommands.execute(principal, input, (command) => runMobileCommand(command, assertAuthorized, principal!, approvalFeatures(ctx.req.headers[APPROVAL_FEATURES_HEADER]), patchCaller, captureRestartSender(ctx.principal)),
      peer ? controllerSurface(peer) : 'mobile', pairing, originalLifetime ? originalHumanPairing.key : undefined);
    if (principal && (commandPairing(ctx) !== pairing || mobileCommands.epoch !== epoch || originalLifetime && !originalHumanPairing.current())) {
      if (response.body.status === 'rejected' && response.body.error?.code === 'authorization_revoked') {
        const denied = mobileCommands.reject('authorization_revoked', 403, response.body.commandId);
        reply(denied.statusCode, denied.body);
      } else {
        reply(403, { error: 'authorization_changed' });
      }
      return;
    }
    if (response.body.status === 'pending' && versions.length === 0) {
      // Legacy callers understand only terminal receipts. Their transport keeps a missing outcome unknown.
      reply(504, { error: 'command_outcome_unknown', commandId: response.body.commandId, epoch }); return;
    }
    logRefusedMobileCommand(response, input);
    reply(response.statusCode, response.body);
  } catch (err) {
    if (isBodyTooLarge(err)) {
      if (dedicatedPatch) { ctx.req.resume(); const denied = mobileCommands.reject('too_large', 413); reply(denied.statusCode, denied.body); return; }
      refuseOversizedMobileCommand(ctx.req, ctx.res); return;
    }
    // telemetry-exempt: invalid JSON/body is reported to the caller and logged by code, without its content.
    const response = mobileCommands.reject('invalid_command', 400);
    logRefusedMobileCommand(response);
    reply(response.statusCode, response.body);
  }
}

/** A refusal's code, status and known command type, so a phone's failure can be told apart afterwards. Never the command's contents. */
function logRefusedMobileCommand(response: MobileResponse, input?: unknown): void {
  if (response.statusCode < 400) return;
  const type = (input as { type?: unknown } | null | undefined)?.type;
  appLog('core:annex', 'warn', 'Mobile command refused', {
    meta: { code: response.body.error?.code, status: response.statusCode, type: (MOBILE_COMMAND_TYPES as readonly unknown[]).includes(type) ? type : 'unknown' },
  });
}

/** A paired controller uses the same runtime-only transition as this host's local UI. */
async function handleAgentRuntimeRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) { if (ctx.method === 'POST') ctx.req.resume(); return; }
  try {
    const agentId = decodeURIComponent(match[1]);
    if (!agentId || agentId.length > 240) throw new RuntimeSwitchError('invalid_agent', 'Invalid agent identity.', 400);
    let input: { mode: RuntimeMode; expectedRuntime?: RuntimeMode } | undefined;
    if (ctx.method === 'POST') {
      const raw: unknown = JSON.parse((await readCappedBody(ctx.req, 1024)).toString('utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((key) => key !== 'mode' && key !== 'expectedRuntime')) throw new RuntimeSwitchError('invalid_runtime', 'Choose Chat or Terminal.', 400);
      input = raw as typeof input;
      if (!input || input.mode !== 'chat' && input.mode !== 'terminal' || input.expectedRuntime !== undefined && input.expectedRuntime !== 'chat' && input.expectedRuntime !== 'terminal') throw new RuntimeSwitchError('invalid_runtime', 'Choose Chat or Terminal.', 400);
    }
    const version = projectStore.projectRegistryMutationState();
    const assertCurrent = () => {
      if (!stillAuthorized(ctx.principal, authorizerDeps) || ctx.principal?.via === 'reverse' && !reverseRequestLive(ctx.req)) throw new RuntimeSwitchError('authorization_revoked', 'Control access changed. Reconnect before trying again.', 403);
      const now = projectStore.projectRegistryMutationState();
      if (now.pending || now.generation !== version.generation) throw new RuntimeSwitchError('stale_state', 'The project changed. Refresh before trying again.');
    };
    assertCurrent();
    const target = await findMobileAgent(agentId);
    assertCurrent();
    if (!target) throw new RuntimeSwitchError('agent_not_found', 'This durable agent is no longer available.', 404);
    if (!input) { sendJson(ctx.res, 200, await readAgentRuntimeInfo(target.project, agentId, assertCurrent)); return; }
    const result = await switchDurableAgentRuntime(target.project, agentId, input.mode, assertCurrent, input.expectedRuntime);
    broadcastSnapshotRefresh();
    sendJson(ctx.res, 200, result);
  } catch (error) {
    if (isBodyTooLarge(error)) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: { code: 'too_large', message: 'Runtime request is too large.' } }); return; }
    if (error instanceof RuntimeSwitchError) { sendJson(ctx.res, error.status, { error: { code: error.code, message: error.message } }); return; }
    if (error instanceof SyntaxError || error instanceof URIError) { sendJson(ctx.res, 400, { error: { code: 'invalid_runtime', message: 'Invalid runtime request.' } }); return; }
    appLog('core:annex', 'warn', 'Runtime switch request failed', { meta: { code: 'runtime_switch_failed' } });
    sendJson(ctx.res, 409, { error: { code: 'runtime_switch_failed', message: 'The runtime request failed. The agent may be stopped. Check the host before retrying.' } });
  }
}

/**
 * A phone uploads one image (raw bytes, image/* or application/octet-stream)
 * for a chat agent that takes images; chat.send then names it in
 * `attachmentIds` (#2453). Pinned mTLS like /mobile/commands, its own body
 * cap (the 1 MB readBody cap stays for everything else), and per-peer limits.
 */
async function handleMobileAttachmentRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const principal = ctx.mobilePrincipal;
  if (!principal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
  const epoch = mobileCommands.epoch;
  const authorized = () => mobileCommands.epoch === epoch && stillAuthorized(ctx.principal, authorizerDeps);
  let registrationLease: agentConfig.DurableRegistrationLease | null = null;
  let bodyRead = false;
  const refuse = (status: number, error: string, retryAfterMs?: number) => {
    if (retryAfterMs !== undefined) ctx.res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
    if (!bodyRead) {
      // Discard a body within the cap so the client reads this answer. A bigger one is
      // drained up to a bound while the answer goes out, then the connection closes.
      const declared = Number(ctx.req.headers['content-length']);
      if (Number.isFinite(declared) && declared <= CHAT_IMAGE_MAX_BYTES && status !== 413) ctx.req.resume();
      else { sendJsonAndDrain(ctx.req, ctx.res, status, { version: 1, error }); return; }
    }
    sendJson(ctx.res, status, { version: 1, error });
  };
  try {
    const agentId = decodeURIComponent(match[1]);
    if (!isUploadContentType(ctx.req.headers['content-type'])) { refuse(415, 'unsupported_media_type'); return; }
    mobileAttachments.checkLimits(principal, Math.min(Number(ctx.req.headers['content-length']) || 0, CHAT_IMAGE_MAX_BYTES));
    const projectGeneration = projectStore.projectRegistryMutationState().generation;
    const info = await findMobileAgent(agentId);
    if ((!info || isDisposedAgent(info.config)) && !trackedQuickAgents.has(agentId)) { refuse(404, 'agent_not_found'); return; }
    const runtime = getAgentRuntime(agentId);
    if (!runtime || runtime.kind !== 'chat' || !runtime.isRunning()) { refuse(409, 'not_chat'); return; }
    if (runtime.getCapabilities?.()?.images !== true) { refuse(409, 'images_not_supported'); return; }
    const quick = trackedQuickAgents.get(agentId);
    const registration = info && !isDisposedAgent(info.config) ? { project: info.project, createdAt: info.config.createdAt } : undefined;
    if (registration && !isDispatcherProjectId(registration.project.id)) {
      registrationLease = await agentConfig.readDurableRegistrationLease(registration.project.path, agentId, registration.createdAt);
      if (!registrationLease) { refuse(404, 'agent_not_found'); return; }
    }
    const body = await readCappedBody(ctx.req, CHAT_IMAGE_MAX_BYTES);
    bodyRead = true;
    // A peer can be revoked while its body is streaming.
    if (!authorized()) { refuse(403, 'authorization_revoked'); return; }
    const beforeWrite = () => {
      if (!authorized() || ctx.principal?.via === 'reverse' && !reverseRequestLive(ctx.req)) throw new MobileUploadError('authorization_revoked', 403);
      // The upload belongs to the exact live runtime and registration resolved
      // before reading its body. Recheck synchronously inside staging's own awaits.
      if (getAgentRuntime(agentId) !== runtime || !runtime.isRunning()) throw new MobileUploadError('not_chat', 409);
      if (runtime.getCapabilities?.()?.images !== true) throw new MobileUploadError('images_not_supported', 409);
      if (registration) {
        const projects = projectStore.projectRegistryMutationState();
        if (projects.pending || projects.generation !== projectGeneration) throw new MobileUploadError('agent_not_found', 404);
        if (isDispatcherProjectId(registration.project.id)) {
          const current = activeDispatcher(agentId)?.config;
          if (!current || isDisposedAgent(current) || current.createdAt !== registration.createdAt) throw new MobileUploadError('agent_not_found', 404);
        } else if (!registrationLease?.isCurrent()) throw new MobileUploadError('agent_not_found', 404);
      } else if (!quick || trackedQuickAgents.get(agentId) !== quick) throw new MobileUploadError('agent_not_found', 404);
    };
    const result = await mobileAttachments.upload(principal, agentId, body, beforeWrite);
    try { beforeWrite(); } catch (error) { await mobileAttachments.discard(principal, agentId, result.attachmentId); throw error; }
    sendJson(ctx.res, 200, result);
  } catch (err) {
    // telemetry-exempt: bounded upload errors go to the caller; image bytes are never logged.
    if (err instanceof MobileUploadError) refuse(err.statusCode, err.code, err.retryAfterMs);
    else refuse(400, 'upload_failed');
  } finally {
    await registrationLease?.close();
  }
}

const ATTACHMENT_NAME_HEADER = 'x-clubhouse-attachment-name';
const MAX_ATTACHMENT_NAME_HEADER_BYTES = 512;

function parseAttachmentNameHeader(raw: string | string[] | undefined): { ok: true; name?: string } | { ok: false } {
  if (raw === undefined) return { ok: true };
  if (Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ATTACHMENT_NAME_HEADER_BYTES || /[\0\r\n]/.test(raw)) {
    return { ok: false };
  }
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded || decoded.includes('\0')) return { ok: false };
    return { ok: true, name: decoded };
  } catch {
    // telemetry-exempt: malformed header encoding returns 400 invalid_header.
    return { ok: false };
  }
}

/**
 * Paired-controller file attachment staging (#4668):
 * POST /api/v1/mobile/agents/:id/file-attachments.
 *
 * Behind pinned mTLS + `controlsThisMachine` + `withSettingsSurface`.
 * Matches local staging's content acceptance (0 bytes up to CHAT_FILE_MAX_BYTES = 20 MB),
 * shares the 20/min and 256 MB/day host-disk bound with image uploads, generates a
 * host-owned random UUID filename with a sanitized allowlisted extension (falling back
 * to `.bin`) stored 0600 inside `attachmentsDir(agentId)`, and rechecks authorization
 * AT COMMIT (immediately before the atomic rename; returning 409 `{committed:true}`
 * if revoked or failing after commit).
 */
async function handleMobileFileAttachmentRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (!ctx.res.destroyed && !ctx.res.writableEnded) ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const replyJson = (status: number, body: unknown) => {
    if (ctx.res.destroyed || ctx.res.writableEnded) return;
    sendJson(ctx.res, status, body);
  };
  const replyJsonAndDrain = (status: number, body: unknown) => {
    if (ctx.res.destroyed || ctx.res.writableEnded) return;
    sendJsonAndDrain(ctx.req, ctx.res, status, body);
  };
  const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration, epoch = mobileCommands.epoch;
  const peer = findPairedPeer(principal.fingerprint);
  if (!peer || !annexPeers.controlsThisMachine(peer)) {
    replyJsonAndDrain(403, { version: 1, error: 'peer_role_not_allowed' });
    return;
  }
  const pairing = humanPairings.capture(principal.fingerprint);
  const authorized = () => {
    const currentPeer = findPairedPeer(principal.fingerprint);
    return !!server && server === tlsServer && generation === serverGeneration
      && mobileCommands.epoch === epoch && pairing.current()
      && !!currentPeer && annexPeers.controlsThisMachine(currentPeer)
      && stillAuthorized(principal, authorizerDeps) && ctx.reauthorize().ok
      && !ctx.req.aborted && !ctx.res.destroyed && reverseRequestLive(ctx.req);
  };
  let registrationLease: agentConfig.DurableRegistrationLease | null = null;
  let bodyRead = false;
  let committed = false;
  const refuse = (status: number, error: string, retryAfterMs?: number) => {
    if (ctx.res.destroyed || ctx.res.writableEnded) return;
    if (retryAfterMs !== undefined) ctx.res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
    if (!bodyRead) {
      const declared = Number(ctx.req.headers['content-length']);
      if (Number.isFinite(declared) && declared <= CHAT_FILE_MAX_BYTES && status !== 413) ctx.req.resume();
      else { replyJsonAndDrain(status, { version: 1, error }); return; }
    }
    replyJson(status, { version: 1, error });
  };
  try {
    const query = new URL(ctx.url, 'http://localhost').searchParams;
    if ([...query.keys()].length > 0) { refuse(400, 'invalid_query'); return; }
    const agentId = validateChatParityAgentId(match[1]);
    if (!agentId) { refuse(400, 'invalid_id'); return; }
    if (!isFileUploadContentType(ctx.req.headers['content-type'])) { refuse(415, 'unsupported_media_type'); return; }
    const nameHeader = parseAttachmentNameHeader(ctx.req.headers[ATTACHMENT_NAME_HEADER]);
    if (!nameHeader.ok) { refuse(400, 'invalid_header'); return; }
    const declared = Number(ctx.req.headers['content-length']);
    if (Number.isFinite(declared) && declared > CHAT_FILE_MAX_BYTES) { refuse(413, 'too_large'); return; }
    mobileAttachments.checkLimits(principal.fingerprint, Math.min(Number.isFinite(declared) && declared > 0 ? declared : 0, CHAT_FILE_MAX_BYTES));
    const projectGeneration = projectStore.projectRegistryMutationState().generation;
    const info = await findMobileAgent(agentId);
    if (!authorized()) { refuse(403, 'authorization_revoked'); return; }
    if ((!info || isDisposedAgent(info.config)) && !trackedQuickAgents.has(agentId)) { refuse(404, 'agent_not_found'); return; }
    const runtime = getAgentRuntime(agentId);
    if (!runtime || runtime.kind !== 'chat' || !runtime.isRunning()) { refuse(409, 'not_chat'); return; }
    const quick = trackedQuickAgents.get(agentId);
    const registration = info && !isDisposedAgent(info.config) ? { project: info.project, createdAt: info.config.createdAt } : undefined;
    if (registration && !isDispatcherProjectId(registration.project.id)) {
      registrationLease = await agentConfig.readDurableRegistrationLease(registration.project.path, agentId, registration.createdAt);
      if (!authorized()) { refuse(403, 'authorization_revoked'); return; }
      if (!registrationLease) { refuse(404, 'agent_not_found'); return; }
    }
    const body = await readCappedBody(ctx.req, CHAT_FILE_MAX_BYTES);
    bodyRead = true;
    if (!authorized()) { refuse(403, 'authorization_revoked'); return; }
    const beforeCommit = () => {
      if (!authorized()) throw new MobileUploadError('authorization_revoked', 403);
      if (getAgentRuntime(agentId) !== runtime || !runtime.isRunning()) throw new MobileUploadError('not_chat', 409);
      if (registration) {
        const projects = projectStore.projectRegistryMutationState();
        if (projects.pending || projects.generation !== projectGeneration) throw new MobileUploadError('agent_not_found', 404);
        if (isDispatcherProjectId(registration.project.id)) {
          const current = activeDispatcher(agentId)?.config;
          if (!current || isDisposedAgent(current) || current.createdAt !== registration.createdAt) throw new MobileUploadError('agent_not_found', 404);
        } else if (!registrationLease?.isCurrent()) throw new MobileUploadError('agent_not_found', 404);
      } else if (!quick || trackedQuickAgents.get(agentId) !== quick) throw new MobileUploadError('agent_not_found', 404);
    };
    const onCommitted = () => { committed = true; };
    const uploadOpts = nameHeader.name !== undefined
      ? { name: nameHeader.name, commit: { beforeCommit, onCommitted } }
      : { commit: { beforeCommit, onCommitted } };
    const result = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () =>
      mobileAttachments.uploadFile(principal.fingerprint, agentId, body, uploadOpts),
    );
    if (!authorized()) {
      if (committed) { replyJson(409, { version: 1, error: 'authorization_revoked', committed: true }); return; }
      replyJson(403, { version: 1, error: 'authorization_revoked' });
      return;
    }
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > ANNEX_CHAT_PARITY_LIMITS.maxResponseBytes) {
      replyJson(500, { version: 1, error: 'response_too_large', ...(committed ? { committed: true } : {}) });
      return;
    }
    replyJson(200, result);
  } catch (err) {
    // telemetry-exempt: bounded upload errors only; never log file paths or bytes.
    if (committed) {
      if (!authorized() || (err instanceof MobileUploadError && err.code === 'authorization_revoked')) {
        replyJson(409, { version: 1, error: 'authorization_revoked', committed: true });
        return;
      }
      replyJson(409, { version: 1, error: 'upload_failed', committed: true });
      return;
    }
    if (err instanceof MobileUploadError) refuse(err.statusCode, err.code, err.retryAfterMs);
    else if (!authorized()) refuse(403, 'authorization_revoked');
    else refuse(500, 'upload_failed');
  } finally {
    await registrationLease?.close();
  }
}

let fileWatchHost: RemoteFileWatches | undefined;
function getFileWatchHost(): RemoteFileWatches {
  return fileWatchHost ??= new RemoteFileWatches(listener => {
    const off = [onDevicePresenceChanged(listener), projectStore.onProjectsChanged(listener), agentConfig.onAgentConfigChanged(listener), agentRegistry.onAuthChange(listener)];
    return () => off.forEach(dispose => dispose());
  });
}
/** Private long polls share the original K stream witness. HTTP completion never renews that authority. */
async function handleFileWatchRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  ctx.res.setHeader('Cache-Control', 'no-store');
  const principal = { ...ctx.principal }, pairing = humanPairings.capture(principal.fingerprint), server = tlsServer, generation = serverGeneration;
  const paired = () => {
    if (!server || tlsServer !== server || serverGeneration !== generation || !pairing.current() || !stillAuthorized(principal, authorizerDeps)) throw new RemoteFileWatchError('watch_authorization_revoked');
  };
  const requestCurrent = () => {
    paired();
    if (ctx.req.socket?.destroyed || ctx.res.destroyed || principal.via === 'reverse' && !reverseRequestLive(ctx.req)) throw new RemoteFileWatchError('watch_transport_retired');
  };
  const owner = JSON.stringify([principal.fingerprint, principal.pin, pairing.key, principal.via]);
  try {
    requestCurrent();
    if (ctx.method === 'POST') {
      const raw = JSON.parse((await readCappedBody(ctx.req, 16384)).toString('utf8'));
      requestCurrent();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !['version', 'target', 'glob', 'connection', 'window'].includes(k))
        || !isRemoteWatchUuid(raw.window)) throw new RemoteFileWatchError('watch_invalid');
      const intent = parseRemoteWatchIntent({ version: raw.version, target: raw.target, glob: raw.glob });
      if (decodeURIComponent(match[1]) !== intent.target.projectId) throw new RemoteFileWatchError('watch_invalid');
      const scope = privateStreamScopes.capture(raw.connection, streamScopeOwner(principal.fingerprint, principal.pin, principal.via));
      const originalRegistration = intent.target.agentId ? agentRegistry.get(intent.target.agentId) : undefined;
      const originalNonce = originalRegistration?.nonce;
      const originalCwd = originalRegistration?.cwd;
      const projects = await projectStore.peekProjectsChecked({ strict: true }); requestCurrent(); scope.current();
      const project = projects.readable && projects.projects.find(p => p.id === intent.target.projectId);
      if (!project) throw new RemoteFileWatchError('watch_target_retired');
      const projectWitness = captureReadOnlyProjectWitness(project);
      let root = project.path, selectedCurrent = () => true;
      if (intent.target.agentId) {
        const id = intent.target.agentId;
        const agents = await agentConfig.peekDurableConfigsChecked(project.path, { strict: true }); requestCurrent(); scope.current();
        if (!projectWitness.current() || !agents.readable) throw new RemoteFileWatchError('watch_target_retired');
        const agent = agents.agents.find(a => a.id === id && !a.disposedAt);
        if (agent) {
          const witness = captureReadOnlyAgentTargetWitness({ project, agent });
          root = agent.worktreePath || project.path; selectedCurrent = () => witness.current();
        } else {
          const registration = originalRegistration, nonce = originalNonce;
          if (!registration || agentRegistry.get(id) !== registration || registration.nonce !== nonce || registration.cwd !== originalCwd || registration.projectPath !== project.path) throw new RemoteFileWatchError('watch_target_retired');
          root = registration.cwd || project.path;
          selectedCurrent = () => agentRegistry.get(id) === registration && registration.nonce === nonce && registration.projectPath === project.path && (registration.cwd || project.path) === root;
        }
      }
      if (intent.target.root !== undefined && path.resolve(intent.target.root) !== path.resolve(root)) throw new RemoteFileWatchError('watch_target_retired');
      const check = () => { paired(); scope.current(); if (!projectWitness.current() || !selectedCurrent()) throw new RemoteFileWatchError('watch_target_retired'); };
      const current = Object.assign(async () => { check(); }, { check });
      const host = getFileWatchHost(), answer = await host.start(owner, raw.window, intent, fileWatchTarget(root, intent.glob, current, listener => scope.onRetired(listener)), JSON.stringify([principal.fingerprint, principal.pin, pairing.key]));
      const abandon = () => { try { host.stop(owner, raw.window, answer); } catch { /* telemetry-exempt: already retired original lease, never log a private credential. */ } };
      const onClose = () => { if (!ctx.res.writableFinished) abandon(); };
      // Reverse cancellation may arrive after the synthetic response finished but before its wire reply.
      ctx.req.once('aborted', abandon);
      ctx.res.once('close', onClose); ctx.res.once('finish', () => ctx.res.off('close', onClose));
      try { requestCurrent(); check(); sendJson(ctx.res, 200, answer); }
      catch (error) { ctx.res.off('close', onClose); ctx.req.off('aborted', abandon); abandon(); throw error; }
      return;
    }
    let credential;
    try { credential = parseRemoteWatchCredential(ctx.req.headers[REMOTE_FILE_WATCH_HEADER]); }
    catch { throw new RemoteFileWatchError('watch_invalid'); }
    const window = credential.window;
    if (credential.watch !== decodeURIComponent(match[1])) throw new RemoteFileWatchError('watch_invalid');
    const host = getFileWatchHost();
    if (ctx.method === 'DELETE') { host.stop(owner, window, credential); sendJson(ctx.res, 200, { version: 1 }); return; }
    const after = new URL(ctx.url, 'https://annex.invalid').searchParams.get('after');
    if (!after || !/^(0|[1-9][0-9]*)$/.test(after)) throw new RemoteFileWatchError('watch_invalid');
    const controller = new AbortController(), abort = () => { if (!ctx.res.writableFinished) controller.abort(); };
    ctx.req.once('aborted', abort); ctx.res.once('close', abort);
    try { await host.poll(owner, window, credential, Number(after), controller.signal, principal.via === 'reverse' ? REMOTE_FILE_WATCH_LIMITS.reversePollMs : REMOTE_FILE_WATCH_LIMITS.pollMs); requestCurrent(); sendJson(ctx.res, 200, host.currentBatch(owner, window, credential)); }
    finally { ctx.req.off('aborted', abort); ctx.res.off('close', abort); }
  } catch (error) {
    if (isBodyTooLarge(error)) { refuseOversizedBody(ctx.req, ctx.res); return; }
    const code = error instanceof AnnexStreamScopeError ? 'watch_transport_retired' : error instanceof RemoteFileWatchError
      ? error.code === 'watch_unavailable' && ctx.method !== 'POST' ? 'watch_gone' : error.code : error instanceof SyntaxError ? 'watch_invalid' : 'watch_unavailable';
    sendJson(ctx.res, code.includes('revoked') || code.includes('retired') ? 403 : code === 'watch_busy' ? 429 : code === 'watch_gone' ? 404 : code === 'watch_unavailable' ? 503 : 400, { error: code });
  }
}

async function handleTerminalFileDropRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  ctx.res.setHeader('Cache-Control', 'no-store');
  const principal = { ...ctx.principal }, pairing = humanPairings.capture(principal.fingerprint), server = tlsServer, generation = serverGeneration;
  const paired = () => { if (!server || tlsServer !== server || serverGeneration !== generation || !pairing.current() || !stillAuthorized(principal, authorizerDeps)) throw new TerminalDropError('terminal_drop_authorization_revoked'); };
  const requestCurrent = () => { paired(); if (ctx.req.socket?.destroyed || ctx.res.destroyed || principal.via === 'reverse' && !reverseRequestLive(ctx.req)) throw new TerminalDropError('terminal_drop_transport_retired'); };
  const owner = JSON.stringify([principal.fingerprint, principal.pin, pairing.key]);
  try {
    requestCurrent();
    const host = getTerminalDropHost(), begin = ctx.url.startsWith('/api/v1/terminals/'), id = decodeURIComponent(match[1]);
    if (ctx.method === 'GET') { sendJson(ctx.res, 200, await host.operations.status(owner, id, requestCurrent)); return; }
    const raw = JSON.parse((await readCappedBody(ctx.req, ctx.url.endsWith('/chunks') ? Math.ceil(TERMINAL_FILE_DROP_LIMITS.chunkBytes / 3) * 4 + 2048 : 16384)).toString('utf8')) as Record<string, unknown>;
    requestCurrent();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1) throw new TerminalDropError('terminal_drop_invalid');
    if (begin) {
      if (Object.keys(raw).some(k => !['version', 'connection', 'files'].includes(k)) || !id || id.length > 256 || id.includes('\0')) throw new TerminalDropError('terminal_drop_invalid');
      const scope = privateStreamScopes.capture(raw.connection, streamScopeOwner(principal.fingerprint, principal.pin, principal.via));
      const ptyIdentity = ptyManager.processIdentity(id), shellOwner = shellOwners.get(id), shellClaim = shellReservations.get(id), registration = agentRegistry.get(id), nonce = registration?.nonce;
      const targetCurrent = () => {
        paired(); scope.current();
        if (!ptyIdentity || ptyManager.processIdentity(id) !== ptyIdentity || ptyManager.isStopping(id) || detachedShells.has(id) || !terminalReadableBy(id, principal)
          || shellOwners.get(id) !== shellOwner || shellReservations.get(id) !== shellClaim || shellOwner && shellOwner !== scope.socket
          || agentRegistry.get(id) !== registration || registration?.nonce !== nonce) throw new TerminalDropError('terminal_drop_target_retired');
      };
      targetCurrent();
      const target: TerminalDropTarget = { current: targetCurrent, onRetired: listener => scope.onRetired(listener), insert: (text, final) => { targetCurrent(); final(); ptyManager.write(id, text); } };
      const answer = await host.operations.begin(owner, { version: 1, files: raw.files }, target);
      const onClose = () => {
        if (!ctx.res.writableFinished) void host.operations.abandon(owner, answer).catch(() => {
          // telemetry-exempt: no body, filename, capability or native error text in an abandoned-admission diagnostic.
          appLog('core:annex', 'warn', 'Terminal drop admission cleanup unavailable', { meta: { code: 'terminal_drop_cleanup_unavailable' } });
        });
      };
      const onFinish = () => ctx.res.off('close', onClose);
      ctx.res.once('close', onClose); ctx.res.once('finish', onFinish);
      try { requestCurrent(); sendJson(ctx.res, 200, answer); }
      catch (error) { ctx.res.off('close', onClose); ctx.res.off('finish', onFinish); await host.operations.abandon(owner, answer); throw error; }
      return;
    }
    if (typeof raw.admission !== 'string' || !/^[a-f0-9]{64}$/.test(raw.admission) || !/^[a-f0-9-]{36}$/.test(id)) throw new TerminalDropError('terminal_drop_invalid');
    const admission = { version: 1 as const, operation: id, admission: raw.admission };
    if (ctx.url.endsWith('/chunks')) {
      if (Object.keys(raw).some(k => !['version', 'admission', 'index', 'offset', 'data'].includes(k))) throw new TerminalDropError('terminal_drop_invalid');
      await host.operations.chunk(owner, admission, raw.index as number, raw.offset as number, raw.data as string, requestCurrent);
      requestCurrent(); sendJson(ctx.res, 200, { version: 1 }); return;
    }
    if (Object.keys(raw).some(k => !['version', 'admission'].includes(k))) throw new TerminalDropError('terminal_drop_invalid');
    const work = host.operations.commit(owner, admission, requestCurrent); ctx.trackOperation?.(work);
    sendJson(ctx.res, 200, await work);
  } catch (error) {
    if (isBodyTooLarge(error)) { refuseOversizedBody(ctx.req, ctx.res); return; }
    const code = error instanceof AnnexStreamScopeError ? 'terminal_drop_transport_retired' : error instanceof TerminalDropError ? error.code : error instanceof SyntaxError ? 'terminal_drop_invalid' : 'terminal_drop_unavailable';
    sendJson(ctx.res, code.includes('revoked') || code.includes('retired') ? 403 : code.includes('busy') ? 429 : 400, { error: code });
  }
}

let agentArtifactsHost: import('./agent-artifact/annex').AgentArtifactAnnexHost | undefined;
/** Dedicated desktop-only namespace. The same table dispatches direct and reverse requests. */
async function handleAgentArtifactsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (ctx.requireMtls()) return;
  const principal = { ...ctx.principal }, server = tlsServer, generation = serverGeneration;
  const peer = findPairedPeer(principal.fingerprint), pairing = humanPairings.capture(principal.fingerprint);
  // Capture the original reverse control-link lifetime independently of request completion/deadline.
  const linkLive = principal.via === 'reverse' ? reverseLinkLiveness.get(ctx.req) : () => true;
  if (!peer || peer.kind === 'phone' || !annexPeers.controlsThisMachine(peer) || !pairing.key) {
    ctx.req.resume(); sendJson(ctx.res, 403, { error: 'agent-artifact:desktop-required' }); return;
  }
  const leaseCurrent = () => {
    const livePeer = findPairedPeer(principal.fingerprint);
    if (!linkLive || !linkLive() || !server || server !== tlsServer || generation !== serverGeneration || !pairing.current() || !livePeer || livePeer.kind === 'phone' || !annexPeers.controlsThisMachine(livePeer) || !stillAuthorized(principal, authorizerDeps)) throw new Error('agent-artifact:retired');
  };
  const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
    leaseCurrent();
    if (ctx.req.aborted || ctx.res.destroyed || ctx.signal?.aborted || !reverseRequestLive(ctx.req) || !ctx.reauthorize().ok) throw new Error('agent-artifact:retired');
  });
  ctx.assertRecoveryCurrent = current;
  try {
    current();
    const bytes = await readCappedBody(ctx.req, 512 * 1024); current();
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const [{ AgentArtifactAnnexHost }, { agentArtifactManager }] = await Promise.all([import('./agent-artifact/annex'), import('./agent-artifact/manager')]); current();
    if (!agentArtifactsHost) agentArtifactsHost = new AgentArtifactAnnexHost(agentArtifactManager());
    const result = agentArtifactsHost.dispatch(decodeURIComponent(match[1]), decodeURIComponent(match[2]), match[3], raw, {
      owner: JSON.stringify([principal.fingerprint, pairing.key]), current, leaseCurrent, linkLive: () => !!linkLive && linkLive(),
    });
    current(); sendPrivateJson(ctx.res, 200, result, current);
  } catch (error) { // telemetry-exempt: artifact bodies, keys, paths and native errors never enter logs or error envelopes.
    if (isBodyTooLarge(error)) { refuseOversizedBody(ctx.req, ctx.res); return; }
    const message = error instanceof Error ? error.message : '';
    const allowed = new Set(['retired', 'denied', 'unavailable', 'rate', 'budget', 'quota', 'envelope', 'transfer', 'chunk-order', 'subscriber', 'peer-update-required']);
    const code = message.startsWith('agent-artifact:') && allowed.has(message.slice(15)) ? message : 'agent-artifact:invalid';
    sendJson(ctx.res, code === 'agent-artifact:retired' || code === 'agent-artifact:denied' ? 403 : 400, { error: code });
  }
}

const ANNEX_HTTP_ROUTE_TABLE: AnnexHttpRoute[] = [
  { method: 'POST', pattern: /^\/api\/v1\/agents\/([^/?#]+)\/agent-artifacts\/([^/?#]+)\/(capabilities)$/, handler: Object.assign(handleAgentArtifactsRoute, { privateRead: true as const }) },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/([^/?#]+)\/agent-artifacts\/([^/?#]+)\/(manifest)$/, handler: Object.assign(handleAgentArtifactsRoute, { privateRead: true as const }) },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/([^/?#]+)\/agent-artifacts\/([^/?#]+)\/(chunk)$/, handler: Object.assign(handleAgentArtifactsRoute, { privateRead: true as const }) },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/([^/?#]+)\/agent-artifacts\/([^/?#]+)\/(data)$/, handler: Object.assign(handleAgentArtifactsRoute, { privateRead: true as const }) },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/([^/?#]+)\/agent-artifacts\/([^/?#]+)\/(subscribe)$/, handler: Object.assign(handleAgentArtifactsRoute, { privateRead: true as const }) },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/]+)\/permissions\/([^/?]+)$/, handler: handleFullQueuedPermissionRoute },
  { method: 'GET', pattern: /^\/api\/v1\/annex\/update-recovery$/, handler: handleUpdateRecoveryRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/projects\/(imports)$/, handler: handleProjectManagementRoute },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/projects\/(imports)\/(cancel)$/, handler: handleProjectManagementRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/projects\/([^/]+)\/(reset-preview)$/, handler: handleProjectManagementRoute },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/projects\/([^/]+)\/(reset)$/, handler: handleProjectManagementRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/projects\/([^/]+)\/(defaults)$/, handler: handleProjectManagementRoute },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/projects\/([^/]+)\/(defaults)$/, handler: handleProjectManagementRoute },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/projects\/(add)$/, handler: handleProjectManagementRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/projects\/([^/]+)\/(close-preview)$/, handler: handleProjectManagementRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/projects\/([^/]+)\/(settings)$/, handler: handleProjectManagementRoute },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/projects\/([^/]+)\/(close)$/, handler: handleProjectManagementRoute },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/projects\/([^/]+)\/(settings)$/, handler: handleProjectManagementRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/settings$/, handler: handleAppSettingsRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/app\/settings$/, handler: handleAppSettingsRoute },
  ...deriveOperationRouteRows('host-availability', handleHostAvailabilityRoute),
  { method: 'GET', pattern: /^\/api\/v1\/relationships\/capabilities$/, handler: (ctx, match) => handleRelationshipsRoute(ctx, 'capabilities', match) },
  { method: 'GET', pattern: /^\/api\/v1\/relationships\/view(\?.*)?$/, handler: (ctx, match) => handleRelationshipsRoute(ctx, 'view', match) },
  { method: 'POST', pattern: /^\/api\/v1\/relationships\/admission$/, handler: (ctx, match) => handleRelationshipsRoute(ctx, 'admit', match) },
  { method: 'POST', pattern: /^\/api\/v1\/relationships\/operations$/, handler: (ctx, match) => handleRelationshipsRoute(ctx, 'submit', match) },
  { method: 'GET', pattern: /^\/api\/v1\/relationships\/operations\/([^/?#]+)(\?.*)?$/, handler: (ctx, match) => handleRelationshipsRoute(ctx, 'status', match) },
  { method: 'GET', pattern: /^\/api\/v1\/app\/startup$/, handler: handleStartupStatusRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?#]+)\/handoff-policy$/, handler: (ctx, match) => handleHandoffPolicyRoute(ctx, 'read', match) },
  { method: 'POST', pattern: /^\/api\/v1\/project-handoff-policy\/operations$/, handler: (ctx, match) => handleHandoffPolicyRoute(ctx, 'submit', match) },
  { method: 'GET', pattern: /^\/api\/v1\/project-handoff-policy\/operations\/([^/?#]+)\/([^/?#]+)$/, handler: (ctx, match) => handleHandoffPolicyRoute(ctx, 'status', match) },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/agents\/([^/]+)\/attachments$/, handler: handleMobileAttachmentRoute },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/agents\/([^/?]+)\/file-attachments(\?.*)?$/, handler: handleMobileFileAttachmentRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/?]+)\/attachments\/([^/?]+)(\?.*)?$/, handler: handleSentFileRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/]+)\/stat(\?.*)?$/, handler: handleMobileStatRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/?]+)\/run-transcript(\?.*)?$/, handler: handleRunTranscriptRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/]+)\/content(\?.*)?$/, handler: handleMobileContentRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/artifacts(\?.*)?$/, handler: handleMobileArtifactInboxRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/artifacts\/([^/?]+)\/content(\?.*)?$/, handler: handleMobileArtifactContentRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/]+)\/link(\?.*)?$/, handler: handleMobileLinkRoute },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/agents\/([^/?]+)\/import-local-image(\?.*)?$/, handler: handleMobileImportLocalImageRoute },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/agents\/([^/?]+)\/retry-handshake(\?.*)?$/, handler: handleMobileRetryHandshakeRoute },
  { method: 'GET', pattern: /^\/api\/v1\/operations\/capabilities$/, handler: handleOperationCapabilitiesRoute },
  { method: 'GET', pattern: /^\/api\/v1\/operations\/receipt(?:\?.*)?$/, handler: handleOperationReceiptRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/capabilities$/, handler: handleMobileCapabilitiesRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/network$/, handler: handleMobileNetworkRoute },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/network\/members$/, handler: handleMobileNetworkMembersRoute },
  { method: 'GET', pattern: /^\/api\/v1\/network\/agent-call-receipt(?:\?.*)?$/, handler: Object.assign(handleNetworkAgentReceiptRoute, { privateRead: true as const }) },
  { method: 'GET', pattern: /^\/api\/v1\/network\/held-message-check(?:\?.*)?$/, handler: Object.assign((ctx: AnnexRouteContext) => handleHeldMessageRoute(ctx), { privateRead: true as const }) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/held-message-cancel$/, handler: handleHeldMessageRoute, responseClass: 'guarded-group-write' },
  { method: 'GET', pattern: /^\/api\/v1\/network\/agent-project-catalog(?:\?.*)?$/, handler: handleAgentProjectCatalogRoute },
  { method: 'POST', pattern: agentCallRoutePattern, handler: handleNetworkAgentCallRoute },
  { method: 'POST', pattern: /^\/api\/v1\/network\/agent-delivery-capabilities$/, handler: handleNetworkAgentDeliveryCapabilitiesRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/notification-settings$/, handler: Object.assign(handleNotificationSettingsRoute, { privateRead: true as const }) },
  { method: 'GET', pattern: /^\/api\/v1\/app\/managed-library(?:\?[^#]*)?$/, handler: Object.assign(handleManagedLibraryRoute, { privateRead: true as const }) },
  { method: 'GET', pattern: /^\/api\/v1\/app\/agent-defaults$/, handler: Object.assign(handleAgentAppDefaultsRoute, { privateRead: true as const }) },
  { method: 'GET', pattern: /^\/api\/v1\/app\/other-preferences$/, handler: Object.assign(handleOtherAppPreferencesRoute, { privateRead: true as const }) },
  { method: 'GET', pattern: /^\/api\/v1\/network\/agent-actions-catalog(?:\?.*)?$/, handler: Object.assign(handleAgentActionsCatalogRoute, { privateRead: true as const }) },
  { method: 'GET', pattern: /^\/api\/v1\/network\/dispatcher-read(?:\?.*)?$/, handler: Object.assign(handleDispatcherReadRoute, { privateRead: true as const }) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/project-links-capabilities$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, PROJECT_LINKS_ROUTE, true) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/project-links$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, PROJECT_LINKS_ROUTE, false) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/linked-project-state-capabilities$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, LINKED_PROJECT_STATE_ROUTE, true) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/linked-project-state$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, LINKED_PROJECT_STATE_ROUTE, false) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/federation-controller-capabilities$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, FEDERATION_CONTROLLER_ROUTE, true) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/federation-controller$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, FEDERATION_CONTROLLER_ROUTE, false) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/connection-directions-capabilities$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, CONNECTION_DIRECTIONS_ROUTE, true) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/connection-directions$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, CONNECTION_DIRECTIONS_ROUTE, false) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/handoff-capacity$/, handler: handleNetworkCapacityRoute },
  { method: 'POST', pattern: /^\/api\/v1\/network\/quota-forecast$/, handler: handleNetworkQuotaForecastRoute },
  { method: 'POST', pattern: /^\/api\/v1\/network\/handoffs$/, handler: handleNetworkHandoffsRoute },
  { method: 'POST', pattern: /^\/api\/v1\/network\/handoffs\/transfer$/, handler: handleNetworkHandoffTransferRoute },
  { method: 'POST', pattern: /^\/api\/v1\/network\/handoffs\/artifacts\/offers$/, handler: Object.assign((ctx: AnnexRouteContext) => handleNetworkArtifactRoute(ctx, false), { privateRead: true as const }) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/handoffs\/artifacts\/transfer$/, handler: Object.assign((ctx: AnnexRouteContext) => handleNetworkArtifactRoute(ctx, true), { privateRead: true as const }) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/connections$/, handler: handleNetworkConnectionsRoute },
  { method: 'POST', pattern: /^\/api\/v1\/network\/group-projects\/sync$/, handler: (ctx) => handleGroupProjectNetworkRoute(ctx, 'sync') },
  { method: 'POST', pattern: /^\/api\/v1\/network\/group-projects\/write$/, handler: (ctx) => handleGroupProjectNetworkRoute(ctx, 'write'), responseClass: 'guarded-group-write' },
  { method: 'POST', pattern: /^\/api\/v1\/network\/group-projects\/changed$/, handler: (ctx) => handleGroupProjectNetworkRoute(ctx, 'changed') },
  { method: 'POST', pattern: /^\/api\/v1\/network\/group-projects\/create$/, handler: (ctx) => handleGroupProjectNetworkRoute(ctx, 'create') },
  { method: 'POST', pattern: /^\/api\/v1\/network\/group-projects\/create-capabilities$/, handler: (ctx) => handleGroupProjectNetworkRoute(ctx, 'create-capabilities') },
  { method: 'POST', pattern: /^\/api\/v1\/network\/group-projects\/roster$/, handler: (ctx) => handleGroupProjectNetworkRoute(ctx, 'roster') },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/canvas$/, handler: handleMobileCanvasRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/canvas\/([^/]+)$/, handler: handleMobileCanvasRoute },
  { method: 'DELETE', pattern: /^\/api\/v1\/mobile\/pairing$/, handler: handleMobilePairingDeleteRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/pairing$/, handler: handleMobilePairingReviewRoute },
  { method: 'POST', pattern: /^\/api\/v1\/annex\/pairing\/recovery$/, handler: handlePairingRecoveryRoute, responseClass: 'pairing-recovery' },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/state$/, handler: handleMobileAgentStateRoute },
  { method: 'GET', pattern: /^\/api\/v1\/network\/dispatcher\/controller\/chat(\?.*)?$/, handler: (ctx) => handleControllerChatRoute(ctx) },
  { method: 'GET', pattern: /^\/api\/v1\/network\/dispatcher\/controller\/chat\/sessions$/, handler: (ctx) => handleControllerChatRoute(ctx, true) },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/]+)\/chat(\?.*)?$/, handler: handleMobileChatRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/]+)\/chat\/sessions$/, handler: handleMobileChatSessionsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/?]+)\/handoffs(?:\?.*)?$/, handler: handleMobileHandoffsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/?]+)\/handoff-targets(?:\?.*)?$/, handler: handleMobileHandoffTargetsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/]+)\/chat\/events\/([^/?]+)(\?.*)?$/, handler: handleMobileFullEventRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/command-receipt(\?.*)?$/, handler: Object.assign(handleMobileCommandReceiptRoute, { privateRead: true as const }) },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/([^/]+)\/managed$/, handler: handleManagedRemoteRoute },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/managed-status-batch$/, handler: handleManagedStatusBatchRoute },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/commands(?:\?receiptVersion=1)?$/, handler: (ctx: AnnexRouteContext) => handleMobileCommandRoute(ctx) },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/projects\/([^/]+)\/create-options$/, handler: handleMobileCreateOptionsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/]+)\/settings$/, handler: handleMobileAgentSettingsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/helper-routing(\?.*)?$/, handler: handleMobileHelperRoutingRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/dispatcher\/settings$/, handler: handleMobileDispatcherSettingsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/sound-pack-imports$/, handler: handleSoundPackImportsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/sound-pack-imports\/capabilities$/, handler: handleSoundPackImportsRoute },
  { method: 'POST', pattern: /^\/api\/v1\/sound-pack-imports\/reviews$/, handler: handleSoundPackImportsRoute },
  { method: 'POST', pattern: /^\/api\/v1\/sound-pack-imports\/operations$/, handler: handleSoundPackImportsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/sound-pack-imports\/operations\/([^/?]+)$/, handler: handleSoundPackImportsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/actions\/catalog$/, handler: handleHumanActionsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/helper-template$/, handler: handleAgentHelperTemplateRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/helper-template\/reviews$/, handler: handleAgentHelperTemplateRoute },
  { method: 'POST', pattern: /^\/api\/v1\/agent-helper-template\/operations$/, handler: handleAgentHelperTemplateRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agent-helper-template\/operations\/([^/?]+)$/, handler: handleAgentHelperTemplateRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/icon$/, handler: hostOperationRoute('agent-icon', 'view') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/icon\/reviews$/, handler: hostOperationRoute('agent-icon', 'review') },
  { method: 'POST', pattern: /^\/api\/v1\/agent-icon\/operations$/, handler: hostOperationRoute('agent-icon', 'submit') },
  { method: 'GET', pattern: /^\/api\/v1\/agent-icon\/operations\/([^/?]+)$/, handler: hostOperationRoute('agent-icon', 'status') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/checkpoints$/, handler: hostOperationRoute('checkpoint', 'view') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/checkpoints\/reviews$/, handler: hostOperationRoute('checkpoint', 'review') },
  { method: 'POST', pattern: /^\/api\/v1\/checkpoint\/operations$/, handler: hostOperationRoute('checkpoint', 'submit') },
  { method: 'GET', pattern: /^\/api\/v1\/checkpoint\/operations\/([^/?]+)$/, handler: hostOperationRoute('checkpoint', 'status') },
  { method: 'GET', pattern: /^\/api\/v1\/folder-settings$/, handler: hostOperationRoute('folder-settings', 'view') },
  { method: 'POST', pattern: /^\/api\/v1\/folder-settings\/reviews$/, handler: hostOperationRoute('folder-settings', 'review') },
  { method: 'POST', pattern: /^\/api\/v1\/folder-settings\/operations$/, handler: hostOperationRoute('folder-settings', 'submit') },
  { method: 'GET', pattern: /^\/api\/v1\/folder-settings\/operations\/([^/?]+)$/, handler: hostOperationRoute('folder-settings', 'status') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/instructions$/, handler: hostOperationRoute('agent-instructions', 'view', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/instructions\/reviews$/, handler: hostOperationRoute('agent-instructions', 'review', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/agent-instructions\/operations$/, handler: hostOperationRoute('agent-instructions', 'submit') },
  { method: 'GET', pattern: /^\/api\/v1\/agent-instructions\/operations\/([^/?]+)$/, handler: hostOperationRoute('agent-instructions', 'status') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-blocks\/new$/, handler: hostOperationRoute('managed-parts', 'view', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-blocks\/new\/reviews$/, handler: hostOperationRoute('managed-parts', 'review', { privateRead: true }) },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-blocks\/parts\/([^/?]+)$/, handler: hostOperationRoute('managed-parts', 'view', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-blocks\/parts\/([^/?]+)\/reviews$/, handler: hostOperationRoute('managed-parts', 'review', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/managed-parts\/operations$/, handler: hostOperationRoute('managed-parts', 'submit') },
  { method: 'GET', pattern: /^\/api\/v1\/managed-parts\/operations\/([^/?]+)$/, handler: hostOperationRoute('managed-parts', 'status') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-skills\/(?:new|parts\/([^/?]+))$/, handler: hostOperationRoute('managed-skills', 'view', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-skills\/(?:new|parts\/([^/?]+))\/reviews$/, handler: hostOperationRoute('managed-skills', 'review', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-skills\/(?:new|parts\/([^/?]+))\/stages$/, handler: managedSkillStageRoute('begin') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-skills\/(?:new|parts\/([^/?]+))\/stages\/([^/?]+)\/chunks\?offset=([0-9]+)$/, handler: managedSkillStageRoute('chunk') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-skills\/(?:new|parts\/([^/?]+))\/stages\/([^/?]+)\/chunks$/, handler: managedSkillStageRoute('append') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-skills\/(?:new|parts\/([^/?]+))\/stages\/([^/?]+)\/seal$/, handler: managedSkillStageRoute('seal') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-skills\/(?:new|parts\/([^/?]+))\/stages\/([^/?]+)$/, handler: managedSkillStageRoute('status') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-skills\/(?:new|parts\/([^/?]+))\/stages\/([^/?]+)\/discard$/, handler: managedSkillStageRoute('discard') },
  { method: 'POST', pattern: /^\/api\/v1\/managed-skills\/operations$/, handler: hostOperationRoute('managed-skills', 'submit') },
  { method: 'GET', pattern: /^\/api\/v1\/managed-skills\/operations\/([^/?]+)$/, handler: hostOperationRoute('managed-skills', 'status') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-mcps\/(?:new|parts\/([^/?]+))$/, handler: hostOperationRoute('managed-mcps', 'view', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-mcps\/(?:new|parts\/([^/?]+))\/reviews$/, handler: hostOperationRoute('managed-mcps', 'review', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-mcps\/(?:new|parts\/([^/?]+))\/stages$/, handler: managedMcpStageRoute('begin') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-mcps\/(?:new|parts\/([^/?]+))\/stages\/([^/?]+)\/chunks\?offset=([0-9]+)$/, handler: managedMcpStageRoute('chunk') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-mcps\/(?:new|parts\/([^/?]+))\/stages\/([^/?]+)\/chunks$/, handler: managedMcpStageRoute('append') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-mcps\/(?:new|parts\/([^/?]+))\/stages\/([^/?]+)\/seal$/, handler: managedMcpStageRoute('seal') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-mcps\/(?:new|parts\/([^/?]+))\/stages\/([^/?]+)$/, handler: managedMcpStageRoute('status') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-mcps\/(?:new|parts\/([^/?]+))\/stages\/([^/?]+)\/discard$/, handler: managedMcpStageRoute('discard') },
  { method: 'POST', pattern: /^\/api\/v1\/managed-mcps\/operations$/, handler: hostOperationRoute('managed-mcps', 'submit') },
  { method: 'GET', pattern: /^\/api\/v1\/managed-mcps\/operations\/([^/?]+)$/, handler: hostOperationRoute('managed-mcps', 'status') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/managed-templates\/new$/, handler: hostOperationRoute('managed-templates', 'view', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/app\/managed-templates\/new\/reviews$/, handler: hostOperationRoute('managed-templates', 'review', { privateRead: true }) },
  { method: 'GET', pattern: /^\/api\/v1\/app\/managed-templates\/templates\/([^/?]+)$/, handler: hostOperationRoute('managed-templates', 'view', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/app\/managed-templates\/templates\/([^/?]+)\/reviews$/, handler: hostOperationRoute('managed-templates', 'review', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/managed-templates\/operations$/, handler: hostOperationRoute('managed-templates', 'submit') },
  { method: 'GET', pattern: /^\/api\/v1\/managed-templates\/operations\/([^/?]+)$/, handler: hostOperationRoute('managed-templates', 'status') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-setup$/, handler: hostOperationRoute('managed-setup', 'view', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-setup\/reviews$/, handler: hostOperationRoute('managed-setup', 'review', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/managed-setup\/operations$/, handler: hostOperationRoute('managed-setup', 'submit') },
  { method: 'GET', pattern: /^\/api\/v1\/managed-setup\/operations\/([^/?]+)$/, handler: hostOperationRoute('managed-setup', 'status') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/skills$/, handler: hostOperationRoute('agent-provider-skills', 'view', { privateRead: true }) },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/skills\/([^/?]+)$/, handler: hostOperationRoute('agent-provider-skills', 'view', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/skills\/([^/?]+)\/reviews$/, handler: hostOperationRoute('agent-provider-skills', 'review', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/agent-provider-skills\/operations$/, handler: hostOperationRoute('agent-provider-skills', 'submit') },
  { method: 'GET', pattern: /^\/api\/v1\/agent-provider-skills\/operations\/([^/?]+)$/, handler: hostOperationRoute('agent-provider-skills', 'status') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/launch-catalog$/, handler: hostOperationRoute('agent-launch-catalog', 'view', { privateRead: true }) },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/mcp-config$/, handler: hostOperationRoute('agent-provider-mcp', 'view', { privateRead: true }) },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/permission-rules$/, handler: hostOperationRoute('agent-permissions', 'view', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/mcp-config\/reviews$/, handler: hostOperationRoute('agent-provider-mcp', 'review', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/permission-rules\/reviews$/, handler: hostOperationRoute('agent-permissions', 'review', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/agent-provider-mcp\/operations$/, handler: hostOperationRoute('agent-provider-mcp', 'submit') },
  { method: 'POST', pattern: /^\/api\/v1\/agent-permissions\/operations$/, handler: hostOperationRoute('agent-permissions', 'submit') },
  { method: 'GET', pattern: /^\/api\/v1\/agent-provider-mcp\/operations\/([^/?]+)$/, handler: hostOperationRoute('agent-provider-mcp', 'status') },
  { method: 'GET', pattern: /^\/api\/v1\/agent-permissions\/operations\/([^/?]+)$/, handler: hostOperationRoute('agent-permissions', 'status') },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/board-retention$/, handler: hostOperationRoute('group-board', 'view', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/board-retention\/reviews$/, handler: hostOperationRoute('group-board', 'review', { privateRead: true }) },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/delete-impact$/, handler: hostOperationRoute('group-delete', 'view', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/delete-impact\/reviews$/, handler: hostOperationRoute('group-delete', 'review', { privateRead: true }), responseClass: 'guarded-group-write' },
  { method: 'POST', pattern: /^\/api\/v1\/group-delete\/operations$/, handler: hostOperationRoute('group-delete', 'submit'), responseClass: 'guarded-group-write' },
  { method: 'GET', pattern: /^\/api\/v1\/group-delete\/operations\/([^/?]+)$/, handler: hostOperationRoute('group-delete', 'status') },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/scope-change(\?[^#]*)?$/, handler: hostOperationRoute('group-scope-apply', 'view', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/scope-change\/reviews$/, handler: hostOperationRoute('group-scope-apply', 'review', { privateRead: true }), responseClass: 'guarded-group-write' },
  { method: 'POST', pattern: /^\/api\/v1\/group-scope\/operations$/, handler: hostOperationRoute('group-scope-apply', 'submit'), responseClass: 'guarded-group-write' },
  { method: 'GET', pattern: /^\/api\/v1\/group-scope\/operations\/([^/?]+)$/, handler: hostOperationRoute('group-scope-apply', 'status') },
  // Read-only scope preview: no review, submit or status rows exist for it.
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/scope-preview(\?[^#]*)?$/, handler: hostOperationRoute('group-scope', 'view', { privateRead: true }) },
  { method: 'POST', pattern: /^\/api\/v1\/group-board\/operations$/, handler: hostOperationRoute('group-board', 'submit') },
  { method: 'GET', pattern: /^\/api\/v1\/group-board\/operations\/([^/?]+)$/, handler: hostOperationRoute('group-board', 'status') },
  { method: 'GET', pattern: /^\/api\/v1\/helper-settings$/, handler: handleHumanHelperSettingsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/helper-settings\/admission$/, handler: handleHumanHelperSettingsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/helper-settings\/operations\/([^/?]+)$/, handler: handleHumanHelperSettingsRoute },
  { method: 'POST', pattern: /^\/api\/v1\/helper-settings\/operations$/, handler: handleHumanHelperSettingsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/actions\/admission$/, handler: handleHumanActionsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/actions\/history\/([^/?]+)$/, handler: handleHumanActionsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/actions\/operations\/([^/?]+)$/, handler: handleHumanActionsRoute },
  { method: 'POST', pattern: /^\/api\/v1\/actions\/operations$/, handler: handleHumanActionsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/marketplace\/catalog$/, handler: handleMarketplaceRoute },
  { method: 'GET', pattern: /^\/api\/v1\/marketplace\/operations\/([^/?#]+)$/, handler: handleMarketplaceRoute },
  { method: 'POST', pattern: /^\/api\/v1\/marketplace\/operations$/, handler: handleMarketplaceRoute },
  { method: 'GET', pattern: /^\/api\/v1\/identity$/, handler: handleIdentityRoute },
  { method: 'GET', pattern: /^\/api\/v1\/annex\/status(\?.*)?$/, handler: handleAnnexStatusRoute },
  { method: 'GET', pattern: /^\/api\/v1\/annex\/settings$/, handler: handleAnnexSettingsGetRoute },
  { method: 'GET', pattern: /^\/api\/v1\/annex\/network-members$/, handler: handleAnnexNetworkMembersGetRoute },
  { method: 'POST', pattern: /^\/api\/v1\/annex\/devices\/rename$/, handler: handleAnnexDeviceRenameRoute },
  { method: 'GET', pattern: /^\/api\/v1\/status$/, handler: handleStatusRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects$/, handler: handleProjectsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/agents$/, handler: handleProjectAgentsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/]+)\/runtime$/, handler: handleAgentRuntimeRoute },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/([^/]+)\/runtime$/, handler: handleAgentRuntimeRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/]+)\/buffer$/, handler: handleAgentBufferRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/]+)\/shell-busy$/, handler: handleShellBusyRoute },
  { method: 'GET', pattern: /^\/api\/v1\/dispatcher\/details(\?.*)?$/, handler: handleSelectedDispatcherDetailsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/dispatcher\/connectable-agents(?:\?.*)?$/, handler: handleDispatcherConnectableAgentsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/dispatcher\/agent-cards\/([^/?]+)(?:\?.*)?$/, handler: handleDispatcherAgentCardGetRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/dispatcher\/agent-cards\/([^/?]+)$/, handler: handleDispatcherAgentCardSaveRoute },
  { method: 'GET', pattern: /^\/api\/v1\/dispatcher\/teaching(?:\?.*)?$/, handler: handleDispatcherTeachingRoute },
  { method: 'GET', pattern: /^\/api\/v1\/dispatcher\/setup\/check-behavior(?:\?.*)?$/, handler: handleDispatcherCheckBehaviorRoute },
  { method: 'POST', pattern: /^\/api\/v1\/dispatcher\/setup\/status$/, handler: handleDispatcherSetupStatusRoute },
  { method: 'POST', pattern: /^\/api\/v1\/dispatcher\/setup\/complete$/, handler: handleDispatcherCompleteSetupRoute },
  { method: 'POST', pattern: /^\/api\/v1\/dispatcher\/setup\/try-personality$/, handler: handleDispatcherTryPersonalityRoute },
  { method: 'GET', pattern: /^\/api\/v1\/dispatcher\/lead(?:\?.*)?$/, handler: handleDispatcherLeadGetRoute },
  { method: 'POST', pattern: /^\/api\/v1\/dispatcher\/lead$/, handler: handleDispatcherLeadSetRoute },
  { method: 'POST', pattern: /^\/api\/v1\/dispatcher\/lead\/take-back$/, handler: handleDispatcherLeadTakeBackRoute },
  { method: 'POST', pattern: /^\/api\/v1\/dispatcher\/lead\/follow-again$/, handler: handleDispatcherLeadFollowAgainRoute },
  { method: 'POST', pattern: /^\/api\/v1\/dispatcher\/lead\/outbox$/, handler: handleDispatcherLeadOutboxRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/]+)\/settings-details$/, handler: handleAgentSettingsDetailsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/?]+)\/(details)(\?.*)?$/, handler: handleAgentSettingsDetailsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/?]+)\/(changes)(\?.*)?$/, handler: handleAgentSettingsDetailsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/delete-patch-artifacts\/([^/?#]+)(\?.*)?$/, handler: Object.assign(handleDeletePatchArtifactRoute, { privateRead: true as const }) },
  { method: 'POST', pattern: /^\/api\/v1\/delete-with-patch\/reviews$/, handler: Object.assign((ctx: AnnexRouteContext, match: RegExpMatchArray) => handleDeletePatchReadRoute(ctx, 'review', match), { privateRead: true as const }) },
  { method: 'GET', pattern: /^\/api\/v1\/delete-with-patch\/operations\/([^/?#]+)\/([^/?#]+)$/, handler: Object.assign((ctx: AnnexRouteContext, match: RegExpMatchArray) => handleDeletePatchReadRoute(ctx, 'status', match), { privateRead: true as const }) },
  { method: 'POST', pattern: /^\/api\/v1\/delete-with-patch\/commands(?:\?receiptVersion=1)?$/, handler: Object.assign((ctx: AnnexRouteContext) => handleMobileCommandRoute(ctx, true), { privateRead: true as const }) },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/]+)\/files\/operation$/, handler: handleProjectFileOperationRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/files\/tree(\?.*)?$/, handler: handleProjectFilesTreeRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/files\/read(\?.*)?$/, handler: handleProjectFilesReadRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/info(\?.*)?$/, handler: handleGitInfoRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/log(\?.*)?$/, handler: handleGitLogRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/diff(\?.*)?$/, handler: handleGitDiffRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/show-commit(\?.*)?$/, handler: handleGitShowCommitRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/commit-diff(\?.*)?$/, handler: handleGitCommitDiffRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/(branch-changes|branch-log|branch-file-patch|pull-request-info)(\?.*)?$/, handler: handleGitReviewRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/list-worktrees(\?.*)?$/, handler: handleGitListWorktreesRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/(diff-numstat|head-sha|github-repo)(\?.*)?$/, handler: handleGitRunReadRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/(discard|push-branch|open-pull-request|stage|unstage|stage-all|unstage-all|commit|push|pull|checkout|stash|stash-pop)$/, handler: handleGitOperationRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/]+)\/sessions(\?.*)?$/, handler: handleSessionListRoute },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/([^/]+)\/sessions\/([^/]+)\/resume$/, handler: handleSessionResumeRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/]+)\/sessions\/([^/]+)\/transcript(\?.*)?$/, handler: handleSessionTranscriptRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/]+)\/sessions\/([^/]+)\/summary(\?.*)?$/, handler: handleSessionSummaryRoute },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/([^/]+)\/permission-response$/, handler: handlePermissionResponseRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/]+)\/agents\/durable$/, handler: handleDurableCreationRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/]+)\/agents\/([^/]+)\/delete$/, handler: handleDurableDeleteRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/durable-config(?:\?.*)?$/, handler: handleDurableConfigGetRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/durable-config$/, handler: handleDurableConfigPatchRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/mcp-servers$/, handler: handleAgentMcpServersRoute },
  { method: 'DELETE', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/skills\/([^/?]+)$/, handler: handleDeleteSkillRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/config-breakdown(?:\?.*)?$/, handler: handleProjectConfigBreakdownRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/config-breakdown\/remove$/, handler: handleRemovePluginInjectionItemRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/projects\/([^/?]+)\/plugins\/([^/?]+)\/agent-defaults$/, handler: handlePluginAgentDefaultsPatchRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/plugins\/([^/?]+)\/managed-parts$/, handler: handlePluginManagedPartsSetRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/plugins\/([^/?]+)\/managed-parts$/, handler: handlePluginManagedPartsReadRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/source-skills\/([^/?]+)$/, handler: handleWriteSourceSkillRoute },
  { method: 'DELETE', pattern: /^\/api\/v1\/projects\/([^/?]+)\/source-skills\/([^/?]+)$/, handler: handleDeleteSourceSkillRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/source-agent-templates\/([^/?]+)$/, handler: handleWriteSourceAgentTemplateRoute },
  { method: 'DELETE', pattern: /^\/api\/v1\/projects\/([^/?]+)\/source-agent-templates\/([^/?]+)$/, handler: handleDeleteSourceAgentTemplateRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/legacy-defaults(?:\?.*)?$/, handler: handleLegacyDefaultsDescribeRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/legacy-defaults\/import-preview(?:\?.*)?$/, handler: handleLegacyDefaultsPreviewImportRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/legacy-defaults\/import$/, handler: handleLegacyDefaultsImportRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/legacy-defaults\/copy-preview(?:\?.*)?$/, handler: handleLegacyDefaultsPreviewCopyRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/legacy-defaults\/copy$/, handler: handleLegacyDefaultsCopyRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/legacy-defaults\/new-agent-copy-preview(?:\?.*)?$/, handler: handleLegacyDefaultsPreviewCopyNewRoute },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/bindings(?:\?.*)?$/, handler: handleConnectionsBindingsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/tool-connections(?:\?.*)?$/, handler: handleConnectionsToolConnectionsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/dispatcher-links(?:\?.*)?$/, handler: handleConnectionsDispatcherLinksRoute },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/sources(?:\?.*)?$/, handler: handleConnectionsSourcesRoute },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/card-targets(?:\?.*)?$/, handler: handleConnectionsCardTargetsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/canvas-targets(?:\?.*)?$/, handler: handleConnectionsCanvasTargetsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/canvas-navigation(?:\?.*)?$/, handler: handleConnectionsCanvasNavigationRoute },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/agent-target(?:\?.*)?$/, handler: handleConnectionsAgentTargetRoute },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/guidance(?:\?.*)?$/, handler: handleConnectionsGuidanceGetRoute },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/guidance\/tool-catalog(?:\?.*)?$/, handler: handleConnectionsToolCatalogGetRoute },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/guidance\/preview$/, handler: handleConnectionsGuidancePreviewRoute },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/guidance$/, handler: handleConnectionsGuidanceSaveRoute },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/instructions$/, handler: handleConnectionsInstructionsSetRoute },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/card$/, handler: handleConnectionsCardAddRoute },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/make-two-way$/, handler: handleConnectionsMakeTwoWayRoute },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/disabled-tools$/, handler: handleConnectionsDisabledToolsSetRoute },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/local-wake$/, handler: handleConnectionsLocalWakeSetRoute },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/sources\/remove$/, handler: handleConnectionsSourceRemoveRoute },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/remote-tools$/, handler: handleConnectionsRemoteToolsSetRoute },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/remote-sources\/remove$/, handler: handleConnectionsRemoteSourceRemoveRoute },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/bind$/, handler: handleConnectionsBindRoute },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/unbind$/, handler: handleConnectionsUnbindRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/agents\/([^/]+)\/worktree-status$/, handler: handleWorktreeStatusRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/helpers(\?.*)?$/, handler: handleAgentHelpersRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/dispose-checks$/, handler: handleAgentDisposeChecksRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/delete-helpers-preview(\?.*)?$/, handler: handleAgentDeleteHelpersPreviewRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/helper-access(\?.*)?$/, handler: handleAgentHelperAccessRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/grants$/, handler: handleAgentGrantsReadRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/cli-config-scopes(\?.*)?$/, handler: handleAgentCliConfigScopesRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/grant-tools$/, handler: handleGrantToolsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agent-backup$/, handler: handleProjectAgentBackupRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/remove-disposed$/, handler: handleAgentRemoveDisposedRoute },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/remove-disposed$/, handler: handleAgentRemoveDisposedManyRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/turn-off-orchestration$/, handler: handleAgentTurnOffOrchestrationRoute },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/([^/?]+)\/sessions\/([^/?]+)\/name$/, handler: handleAgentSessionNameRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/grants$/, handler: handleAgentSetGrantRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/grants\/reset$/, handler: handleAgentResetGrantsRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/grants\/undo$/, handler: handleAgentUndoGrantChangeRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agent-backup\/restore$/, handler: handleProjectAgentBackupRestoreRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/repo-keys$/, handler: handleProjectRepoKeysRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/check-git$/, handler: handleProjectCheckGitRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/git-init$/, handler: handleProjectGitInitRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/reorder$/, handler: handleProjectReorderRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/clubhouse-files$/, handler: handleProjectClubhouseFilesRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/state$/, handler: handleProjectStateApplyRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/launch-wrapper$/, handler: handleProjectWriteLaunchWrapperRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/mcp-catalog$/, handler: handleProjectWriteMcpCatalogRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/default-mcps$/, handler: handleProjectWriteDefaultMcpsRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/links$/, handler: handleProjectLinksApplyRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/reset$/, handler: handleProjectResetRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/imports\/retire-review$/, handler: handleProjectImportRetireReviewRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/imports\/retire$/, handler: handleProjectImportRetireRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/logging\/settings$/, handler: handleAppLoggingSettingsGetRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/app\/logging\/settings$/, handler: handleAppLoggingSettingsPatchRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/logging\/namespaces$/, handler: handleAppLoggingNamespacesRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/theme$/, handler: handleAppThemeGetRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/theme$/, handler: handleAppThemeSaveRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/orchestrators$/, handler: handleAppOrchestratorsGetRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/app\/orchestrators$/, handler: handleAppOrchestratorsPatchRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/orchestrators\/hook-server$/, handler: handleAppOrchestratorHookServerRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/headless-settings$/, handler: handleAppHeadlessSettingsGetRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/app\/headless-settings$/, handler: handleAppHeadlessSettingsPatchRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/default-access$/, handler: handleAppDefaultAccessGetRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/default-access$/, handler: handleAppDefaultAccessSetRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/orchestration-settings$/, handler: handleAppOrchestrationSettingsGetRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/app\/orchestration-settings$/, handler: handleAppOrchestrationSettingsPatchRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/session-settings$/, handler: handleAppSessionSettingsGetRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/app\/session-settings$/, handler: handleAppSessionSettingsPatchRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/experimental-settings$/, handler: handleAppExperimentalSettingsGetRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/usage-summary(\?.*)?$/, handler: handleAppUsageSummaryGetRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/sound-packs$/, handler: handleAppSoundPacksGetRoute },
  { method: 'DELETE', pattern: /^\/api\/v1\/app\/sound-packs\/([^/?]+)$/, handler: handleAppSoundPackDeleteRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/update-status$/, handler: handleAppUpdateStatusGetRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/feedback\/status$/, handler: handleAppFeedbackStatusGetRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/feedback\/connect$/, handler: handleAppFeedbackConnectRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/feedback\/disconnect$/, handler: handleAppFeedbackDisconnectRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/feedback\/held\/release$/, handler: handleAppFeedbackHeldReleaseRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/feedback\/held\/clear$/, handler: handleAppFeedbackHeldClearRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/telemetry\/status$/, handler: handleAppTelemetryStatusGetRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/telemetry\/preview$/, handler: handleAppTelemetryPreviewGetRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/azure$/, handler: handleAppTelemetrySaveAzureRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/azure\/clear$/, handler: handleAppTelemetryClearAzureRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/otlp$/, handler: handleAppTelemetrySaveOtlpRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/otlp\/clear$/, handler: handleAppTelemetryClearOtlpRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/filter$/, handler: handleAppTelemetrySetFilterRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/advanced$/, handler: handleAppTelemetrySetAdvancedRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/test$/, handler: handleAppTelemetrySendTestRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/reset-id$/, handler: handleAppTelemetryResetIdRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/clear-offline$/, handler: handleAppTelemetryClearOfflineRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/delete-local-data$/, handler: handleAppTelemetryDeleteLocalDataRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/resume$/, handler: handleAppTelemetryResumeRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/telemetry\/destinations\/([^/?]+)\/backfill\/offer$/, handler: handleAppTelemetryBackfillOfferRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/destinations\/([^/?]+)\/backfill\/start$/, handler: handleAppTelemetryBackfillStartRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/telemetry\/destinations\/([^/?]+)\/backfill\/status$/, handler: handleAppTelemetryBackfillStatusRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/destinations\/([^/?]+)\/backfill\/cancel$/, handler: handleAppTelemetryBackfillCancelRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/destinations\/([^/?]+)\/backfill\/dismiss$/, handler: handleAppTelemetryBackfillDismissRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/managed-library\/parts(?:\?[^#]*)?$/, handler: handleManagedPartsListRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/managed-library\/parts$/, handler: handleManagedPartCreateRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/managed-library\/parts\/([^/?]+)$/, handler: handleManagedPartGetRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/app\/managed-library\/parts\/([^/?]+)$/, handler: handleManagedPartUpdateRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/managed-library\/parts\/([^/?]+)\/fork$/, handler: handleManagedPartForkRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/managed-library\/parts\/([^/?]+)\/delete$/, handler: handleManagedPartDeleteRoute },
  { method: 'POST', pattern: /^\/api\/v1\/app\/managed-library\/parts\/([^/?]+)\/restore-revision$/, handler: handleManagedPartRestoreRevisionRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/managed-library\/parts\/([^/?]+)\/consumers$/, handler: handleManagedPartConsumersRoute },
  { method: 'DELETE', pattern: /^\/api\/v1\/app\/managed-library\/templates\/([^/?]+)$/, handler: handleManagedTemplateDeleteRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/managed-library\/model-efforts(?:\?[^#]*)?$/, handler: handleManagedModelEffortsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/managed-library\/project-templates$/, handler: handleManagedProjectTemplatesRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/managed\/git-excludes$/, handler: handleManagedProjectGitExcludesRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/managed\/parts$/, handler: handleManagedProjectPartsRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/managed\/parts\/review$/, handler: handleManagedProjectPartReviewRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/managed\/parts\/add$/, handler: handleManagedProjectPartAddRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/managed\/parts\/([^/?]+)\/update$/, handler: handleManagedProjectPartUpdateRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/managed\/parts\/([^/?]+)\/keep$/, handler: handleManagedProjectPartKeepRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/managed\/templates\/review$/, handler: handleManagedProjectTemplateReviewRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/managed\/templates\/add$/, handler: handleManagedProjectTemplateAddRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/managed\/templates\/([^/?]+)\/update$/, handler: handleManagedProjectTemplateUpdateRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/managed\/templates\/([^/?]+)\/keep$/, handler: handleManagedProjectTemplateKeepRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/managed\/preview-draft$/, handler: handleManagedPreviewDraftRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/managed\/agents$/, handler: handleManagedAgentCreateRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-hooks$/, handler: handleManagedHooksRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed\/preview$/, handler: handleManagedPreviewRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed\/preview-unmanage$/, handler: handleManagedPreviewUnmanageRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed\/unmanage$/, handler: handleManagedAgentUnmanageRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed\/preview-convert$/, handler: handleManagedPreviewConvertRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed\/convert$/, handler: handleManagedAgentConvertRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed\/settings$/, handler: handleManagedAgentApplySettingsRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed\/clubhouse-features$/, handler: handleManagedAgentClubhouseFeaturesRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed\/persona-copies$/, handler: handleManagedPersonaCopiesRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed\/persona-copies\/remove$/, handler: handleManagedAgentRemovePersonaCopiesRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed\/template-from-agent$/, handler: handleManagedTemplateFromAgentRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/host-views(?:\?[^#]*)?$/, handler: handleGroupParityListRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/scope-options$/, handler: handleGroupParityScopeOptionsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/coverage(?:\?[^#]*)?$/, handler: handleGroupParityCoverageRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/create-hosts$/, handler: handleGroupParityCreateHostsRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/create-on-host$/, handler: handleGroupParityCreateOnHostRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/preview-auto-join$/, handler: handleGroupParityPreviewAutoJoinRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/host-view$/, handler: handleGroupParityHostViewRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/operations$/, handler: handleGroupParityOperationsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/retention$/, handler: handleGroupParityRetentionGetRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/estimate-trim(?:\?[^#]*)?$/, handler: handleGroupParityEstimateTrimRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/membership$/, handler: handleGroupParityMembersRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/roster$/, handler: handleGroupParityRosterRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/inject-message$/, handler: handleGroupParityInjectMessageRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/dismiss-refusals$/, handler: handleGroupParityDismissRefusalsRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/retention$/, handler: handleGroupParityRetentionSaveRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/auto-join-offer$/, handler: handleGroupParityAutoJoinOfferRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/members\/add$/, handler: handleGroupParityAddMemberRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/members\/exclude$/, handler: handleGroupParityExcludeMemberRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/members\/confirm-unlinked$/, handler: handleGroupParityConfirmUnlinkedMembersRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/automatic-membership$/, handler: handleGroupParitySetAutomaticMembershipRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/own-grants$/, handler: Object.assign(handleGroupProjectOwnGrantRoute, { privateRead: true as const }) },
  { method: 'GET', pattern: /^\/api\/v1\/goobers\/state$/, handler: handleGoobersStateRoute },
  { method: 'POST', pattern: /^\/api\/v1\/goobers\/validate-root$/, handler: handleGoobersValidateRootRoute },
  { method: 'GET', pattern: /^\/api\/v1\/goobers\/runs(?:\?[^#]*)?$/, handler: handleGoobersListRunsRoute },
  { method: 'POST', pattern: /^\/api\/v1\/goobers\/connect$/, handler: handleGoobersConnectRoute },
  { method: 'POST', pattern: /^\/api\/v1\/goobers\/disconnect$/, handler: handleGoobersDisconnectRoute },
  { method: 'POST', pattern: /^\/api\/v1\/goobers\/daemon\/start$/, handler: handleGoobersDaemonStartRoute },
  { method: 'POST', pattern: /^\/api\/v1\/goobers\/daemon\/stop$/, handler: handleGoobersDaemonStopRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/]+?)(\?.*)?$/, handler: handleGroupProjectGetRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/bulletin\/digest(\?.*)?$/, handler: handleGroupProjectDigestRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/bulletin\/topics\/([^/?]+)(\?.*)?$/, handler: handleGroupProjectTopicRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/bulletin\/messages(\?.*)?$/, handler: handleGroupProjectAllMessagesRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/bulletin\/messages$/, handler: handleGroupProjectPostMessageRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/roles\/operations\/([^/?]+)$/, handler: Object.assign(handleGroupProjectRolesRoute, { privateRead: true as const }) },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/roles$/, handler: Object.assign(handleGroupProjectRolesRoute, { privateRead: true as const }) },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/polling$/, handler: handleGroupProjectPollingRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/shoulder-tap$/, handler: handleGroupProjectShoulderTapRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/roles$/, handler: Object.assign(handleGroupProjectRolesRoute, { privateRead: true as const }) },
  { method: 'DELETE', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/bulletin\/topics\/([^/]+)\/messages\/([^/]+)$/, handler: handleGroupProjectDeleteMessageRoute },
  { method: 'DELETE', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/bulletin\/topics\/([^/?]+)$/, handler: handleGroupProjectDeleteTopicRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/bulletin\/topics\/([^/]+)\/protection$/, handler: handleGroupProjectBulletinProtectionRoute },
  { method: 'POST', pattern: /^\/api\/v1\/inject-message$/, handler: handleGroupProjectInjectRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/group-projects\/([^/]+?)$/, handler: handleGroupProjectPatchRoute },
  { method: 'GET', pattern: /^\/api\/v1\/icons\/agent\/([^/?]+)(\?.*)?$/, handler: handleAgentIconRoute },
  { method: 'GET', pattern: /^\/api\/v1\/icons\/project\/([^/?]+)(\?.*)?$/, handler: handleProjectIconRoute },
  { method: 'POST', pattern: /^\/api\/v1\/terminals\/([^/?]+)\/file-drops$/, handler: handleTerminalFileDropRoute },
  { method: 'POST', pattern: /^\/api\/v1\/terminal-file-drops\/([^/?]+)\/chunks$/, handler: handleTerminalFileDropRoute },
  { method: 'POST', pattern: /^\/api\/v1\/terminal-file-drops\/([^/?]+)\/commit$/, handler: handleTerminalFileDropRoute },
  { method: 'GET', pattern: /^\/api\/v1\/terminal-file-drops\/([^/?]+)\/status$/, handler: handleTerminalFileDropRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/files\/watches$/, handler: handleFileWatchRoute },
  { method: 'GET', pattern: /^\/api\/v1\/file-watches\/([^/?]+)\/events(?:\?.*)?$/, handler: handleFileWatchRoute },
  { method: 'DELETE', pattern: /^\/api\/v1\/file-watches\/([^/?]+)$/, handler: handleFileWatchRoute },
  ...(Object.keys(VOICE_ROUTES) as VoiceRouteKind[]).map((kind) => ({ ...VOICE_ROUTES[kind], handler: voiceRouteHandler(kind) })),
];

/** The REST route table's methods and patterns (telemetry route templates are checked against it). */
export function annexHttpRoutes(): ReadonlyArray<{ method: string; pattern: RegExp }> {
  return ANNEX_HTTP_ROUTE_TABLE.map(({ method, pattern }) => ({ method, pattern }));
}

export function resolveAnnexHttpRoute(method: string, url: string): AnnexHttpRoute | undefined {
  return ANNEX_HTTP_ROUTE_TABLE.find((route) => route.method === method && route.pattern.test(url));
}

// ---------------------------------------------------------------------------
// Main-port request handler (serves authenticated endpoints)
// ---------------------------------------------------------------------------

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = req.url || '/';
  const method = req.method || 'GET';

  // CORS headers — restrict to local origins only
  const origin = req.headers.origin || '';
  if (isAllowedCorsOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  if (method === 'OPTIONS') {
    const auth = authenticatePeer(req.socket);
    if (!isRefusal(auth)) { rememberClientHeader(req, auth.fingerprint, auth.principal.pin); serverClientHeader(res); }
    res.writeHead(204);
    res.end();
    return;
  }

  // Mobile bootstrap: only PIN pairing, only over TLS. All control remains authenticated.
  if (method === 'POST' && url === '/pair' && (req.socket as tls.TLSSocket).encrypted) {
    await handleTlsPair(req, res);
    return;
  }

  if (url.startsWith('/api/v1/mobile/')) res.setHeader('Cache-Control', 'no-store');

  // Every endpoint on the main server needs a paired controller's pinned certificate.
  const auth = authenticatePeer(req.socket);
  if (isRefusal(auth)) {
    logRefusedPeer('rest', auth, req.socket.remoteAddress);
    req.resume();
    // Mobile routes keep their documented answer to a request with no client certificate at all.
    if (auth.error === 'unauthorized' && url.startsWith('/api/v1/mobile/')) {
      if (method === 'POST' && /^\/api\/v1\/mobile\/commands(\?|$)/.test(url)) {
        const response = mobileCommands.reject('client_certificate_required', 403);
        sendJson(res, response.statusCode, response.body);
      } else {
        sendJson(res, 403, { error: 'client_certificate_required' });
      }
      return;
    }
    sendJson(res, auth.status, { error: auth.error, message: auth.message });
    return;
  }
  const { principal } = auth;
  rememberClientHeader(req, principal.fingerprint, principal.pin);
  serverClientHeader(res);
  const mobilePrincipal = principal.fingerprint;
  annexPeers.updateLastSeen(auth.fingerprint);
  const reauthorize = () => reauthorizeDirect(req.socket, principal);

  /**
   * Destructive routes check the peer again when they act, so one removed while
   * its request was in flight is refused. Returns true if refused.
   */
  function requireMtls(): boolean {
    const recheck = reauthorize();
    if (!isRefusal(recheck)) return false;
    appLog('core:annex', 'warn', 'Refused a destructive request from a peer no longer paired', { meta: { method, url: url.split('?')[0], error: recheck.error } });
    recordControlDenied('rest');
    sendJson(res, recheck.status, { error: recheck.error, message: recheck.message });
    return true;
  }

  const route = resolveAnnexHttpRoute(method, url);
  if (route) {
    const match = url.match(route.pattern);
    if (match) {
      await withRemoteParent(restTraceparent(req.headers.traceparent, true), () =>
        annexRestFlow(method, route.pattern, () => res.statusCode, () =>
          traceHttpResponse(res, () => dispatchRoute({ req, res, url, method, requireMtls, principal, reauthorize, mobilePrincipal }, route, match))),
        true,
      );
      return;
    }
  }

  sendJson(res, 404, { error: 'not_found' });
}

// ---------------------------------------------------------------------------
// Reverse requests (#3613 P3): the same route table, for a principal via reverse
// ---------------------------------------------------------------------------

/**
 * Self-removal review and removal stay with the device that holds the pairing.
 * `/pair` and the plain pairing port remain outside this route table. The
 * separate explicit recovery POST uses normal original-principal authority.
 */
const REVERSE_EXCLUDED_ROUTES: ReadonlyArray<{ method: string; pattern: RegExp }> = [
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/pairing(\?.*)?$/ },
  { method: 'DELETE', pattern: /^\/api\/v1\/mobile\/pairing(\?.*)?$/ },
];

/** Response headers that describe the HTTP connection, not the answer: not carried. */
const REVERSE_DROPPED_RESPONSE_HEADERS = new Set(['connection', 'content-length', 'transfer-encoding', 'keep-alive']);

/**
 * What a route handler writes its answer to, for a reverse request: the parts
 * of `http.ServerResponse` the handlers use. Keeps at most one byte more than a
 * transport budget can carry, so a bounded response is refused without
 * holding all of it. Bulk file reads retain the existing uncapped body.
 */
class ReverseResponse extends EventEmitter {
  statusCode = 200;
  headersSent = false;
  writableEnded = false;
  writableFinished = false;
  destroyed = false;
  private readonly headers = new Map<string, string>();
  private readonly chunks: Buffer[] = [];
  private bytes = 0;

  constructor(private readonly limit = CONTROL_FRAME_MAX_BYTES) { super(); }

  setHeader(name: string, value: string | number | readonly string[]): this {
    this.headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value));
    return this;
  }
  getHeader(name: string): string | undefined { return this.headers.get(name.toLowerCase()); }
  hasHeader(name: string): boolean { return this.headers.has(name.toLowerCase()); }
  removeHeader(name: string): void { this.headers.delete(name.toLowerCase()); }
  flushHeaders(): void { this.headersSent = true; }

  writeHead(status: number, reasonOrHeaders?: string | http.OutgoingHttpHeaders, maybeHeaders?: http.OutgoingHttpHeaders): this {
    this.statusCode = status;
    const headers = typeof reasonOrHeaders === 'object' ? reasonOrHeaders : maybeHeaders;
    for (const [name, value] of Object.entries(headers ?? {})) if (value !== undefined) this.setHeader(name, value as string | number | string[]);
    this.headersSent = true;
    return this;
  }

  write(chunk: string | Buffer | Uint8Array, encodingOrCb?: BufferEncoding | (() => void), cb?: () => void): boolean {
    if (this.writableEnded || this.destroyed) return false;
    this.headersSent = true;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, typeof encodingOrCb === 'string' ? encodingOrCb : 'utf8') : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const room = this.limit + 1 - this.bytes;
    if (room > 0) this.chunks.push(buf.length > room ? buf.subarray(0, room) : buf);
    this.bytes += Math.min(buf.length, Math.max(room, 0));
    const done = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    done?.();
    return true;
  }

  end(chunk?: string | Buffer | Uint8Array | (() => void), encodingOrCb?: BufferEncoding | (() => void), cb?: () => void): this {
    // Cut off (its time ran out): a late end() doesn't make the response complete.
    if (this.writableEnded || this.destroyed) return this;
    if (typeof chunk === 'function') { cb = chunk; chunk = undefined; }
    if (chunk !== undefined) this.write(chunk as string | Buffer | Uint8Array, encodingOrCb);
    this.headersSent = true;
    this.writableEnded = true;
    this.writableFinished = true;
    (typeof encodingOrCb === 'function' ? encodingOrCb : cb)?.();
    this.emit('finish');
    this.emit('close');
    return this;
  }

  destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.emit('close');
    return this;
  }

  /** The answer, and whether the handler completed it with end(). Only a complete one is sent or remembered. */
  result(): annexControl.DispatchResult {
    const headers: Record<string, string> = {};
    for (const [name, value] of this.headers) if (!REVERSE_DROPPED_RESPONSE_HEADERS.has(name)) headers[name] = value;
    return { status: this.statusCode, headers, body: this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks), complete: this.writableEnded };
  }
}

/**
 * The request a route handler reads, for a reverse request: the method, URL,
 * the allowed headers and the body, from no TLS socket. Anything that reads the
 * socket for a certificate finds none and refuses.
 */
const reverseRequestLiveness = new WeakMap<http.IncomingMessage, () => boolean>();
const reverseLinkLiveness = new WeakMap<http.IncomingMessage, () => boolean>();
function reverseRequestLive(req: http.IncomingMessage): boolean { return reverseRequestLiveness.get(req)?.() ?? true; }

function reverseIncomingMessage(request: ControlHttpRequest, body: Buffer, ctx: annexControl.DispatchContext): http.IncomingMessage {
  const headers: http.IncomingHttpHeaders = {};
  for (const name of CONTROL_REQUEST_HEADERS) {
    const value = request.headers?.[name];
    if (value !== undefined) headers[name] = value;
  }
  if (request.method !== 'GET' || body.length) headers['content-length'] = String(body.length);
  const socket = { remoteAddress: ctx.remoteAddress, encrypted: false };
  const req = Object.assign(new Readable({ read() { /* the body is pushed whole */ } }), {
    method: request.method, url: request.path, headers, httpVersion: '1.1', socket, connection: socket,
    // The control frame already contains the whole request, even after Readable auto-destroys on end.
    complete: true, aborted: false,
  });
  if (body.length) req.push(body);
  req.push(null);
  // The requester stopped waiting (cancelled, or the connection went): the handler sees its request close, as a direct one would.
  const onAbort = () => { req.aborted = true; req.emit('aborted'); req.destroy(); };
  if (ctx.signal.aborted) onAbort();
  else ctx.signal.addEventListener('abort', onAbort, { once: true });
  reverseRequestLiveness.set(req as unknown as http.IncomingMessage, () => ctx.linkOpen() && !ctx.signal.aborted && !ctx.deadline.aborted);
  reverseLinkLiveness.set(req as unknown as http.IncomingMessage, ctx.linkOpen);
  return req as unknown as http.IncomingMessage;
}

/**
 * Runs a reverse request already authorized as `principal` (via reverse)
 * through the route table, exactly as a direct request from the same peer.
 * Rechecks mid-request read the pairing as it is now; the connection's
 * identity and certificate were fixed when it opened, so there is nothing to
 * re-read from it, and a dropped connection doesn't turn into a refusal a
 * retry would be answered with. The result is `complete` only when the
 * handler ended its response; a response cut off at the deadline is never
 * sent or remembered as an answer.
 */
async function dispatchReverseRequest(principal: AnnexPrincipal, request: ControlHttpRequest, ctx: annexControl.DispatchContext): Promise<annexControl.DispatchResult> {
  const res = new ReverseResponse(ctx.responseLimit);
  const url = request.path;
  const method = request.method;
  if (!tlsServer) {
    sendJson(res as unknown as http.ServerResponse, 503, { error: 'unavailable' });
    return res.result();
  }
  const excluded = REVERSE_EXCLUDED_ROUTES.some((route) => route.method === method && route.pattern.test(url));
  const route = excluded ? undefined : resolveAnnexHttpRoute(method, url);
  const match = route ? url.match(route.pattern) : null;
  if (!route || !match) {
    sendJson(res as unknown as http.ServerResponse, 404, { error: 'not_found' });
    return res.result();
  }
  const assertRecoveryCurrent = route.responseClass === 'pairing-recovery' || route.responseClass === 'guarded-group-write' || route.handler.privateRead ? captureRecoveryPublication(principal, ctx) : undefined;
  const req = reverseIncomingMessage(request, decodeControlBody(request.body, request.encoding), ctx);
  // Only when its time is up is the response cut off. A cancel leaves it be, so a handler that finishes
  // anyway still leaves its real answer for a retry; until then the run holds its slot.
  if (ctx.deadline.aborted) res.destroy();
  else ctx.deadline.addEventListener('abort', () => res.destroy(), { once: true });
  annexPeers.updateLastSeen(principal.fingerprint);
  const reauthorizeNow = (): PeerAuthResult => (tlsServer ? reauthorize(principal, authorizerDeps) : refuse(401, 'unauthorized'));
  const requireMtls = (): boolean => {
    const recheck = reauthorizeNow();
    if (!isRefusal(recheck)) return false;
    appLog('core:annex', 'warn', 'Refused a destructive reverse request from a peer no longer allowed', { meta: { method, url: url.split('?')[0], error: recheck.error } });
    recordControlDenied('rest');
    sendJson(res as unknown as http.ServerResponse, recheck.status, { error: recheck.error, message: recheck.message });
    return true;
  };
  const serverRes = res as unknown as http.ServerResponse;
  serverClientHeader(serverRes);
  const operations: Array<Promise<unknown>> = [];
  const trackOperation = (operation: Promise<unknown>) => { operations.push(operation); };
  const routeContext: AnnexRouteContext = {
    req, res: serverRes, url, method, requireMtls, principal, reauthorize: reauthorizeNow, mobilePrincipal: principal.fingerprint, trackOperation, signal: ctx.signal,
    ...(assertRecoveryCurrent && { assertRecoveryCurrent }),
  };
  await withRemoteParent(restTraceparent(req.headers.traceparent, true), () =>
    annexRestFlow(method, route.pattern, () => res.statusCode, () =>
      traceHttpResponse(serverRes, () => dispatchRoute(routeContext, route, match))),
    true,
  );
  // The answer goes now; the slot is held until the route's own work has settled too, even past a cut-off response.
  return { ...res.result(), ...(routeContext.assertRecoveryCurrent && { assertRecoveryCurrent: routeContext.assertRecoveryCurrent }), operations: Promise.allSettled(operations).then((): void => undefined) };
}

/** Separate factory retains no response bytes; applies through the actual ws.send. */
function captureRecoveryPublication(principal: AnnexPrincipal, ctx: annexControl.DispatchContext): () => void {
  const server = tlsServer, generation = serverGeneration, original = { ...principal };
  const pairing = humanPairings.capture(principal.fingerprint);
  return () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current()
      || !stillAuthorized(original, authorizerDeps) || ctx.signal.aborted || ctx.deadline.aborted || !ctx.linkOpen()) throw new Error('pairing_request_retired');
  };
}

/** What the control connection asks of this server while it runs (#3613 P3). */
const controlInboundAuthority: annexControl.InboundAuthority = {
  accept(socket) {
    const caller = directCaller(socket);
    const result = caller ? authorizeControlLink(caller, authorizerDeps) : refuse(401, 'unauthorized');
    if (isRefusal(result)) return { ok: false, status: result.status, error: result.error, message: result.message };
    // An accepted control link is a first connection too: a member may connect only this way (#4410).
    awaitingFirstConnection.delete(result.fingerprint);
    return { ok: true, fingerprint: result.fingerprint, pin: result.principal.pin };
  },
  stillAllowed: (fingerprint, pin) => !!tlsServer && authorizeControlLink({ fingerprint, pin, via: 'direct' }, authorizerDeps).ok,
};

/**
 * A reverse subscription served as a /ws client (#3613 P4). It has the surface
 * the server uses on a /ws socket and sits in `wss.clients`, registered as the
 * subscriber's own mTLS socket would be (its identity, the certificate the
 * control connection verified), so the snapshot, held frames, broadcasts,
 * grant filtering, member no-lock, heartbeat and revocation all apply to it
 * unchanged. It has no `message` listener: the only way in is the control
 * connection's `client` frames (P5), handed to handleWsMessage directly. Its
 * shells are its own, and on its end they detach for the same reattach grace a
 * direct socket's do (#3843), fenced as reverse.
 */
class ReverseSubscriber extends EventEmitter {
  readyState: number = WebSocket.OPEN;

  constructor(private readonly sink: annexControl.SubscriptionSink) { super(); }

  send(data: string | Buffer): void {
    if (this.readyState !== WebSocket.OPEN) return;
    // Refused (the subscriber lost access, the frame can't fit, or the connection went): it's over.
    if (!this.sink.send(typeof data === 'string' ? data : data.toString())) this.finish(1000, 'subscription_ended', false);
  }

  /** Stop and resume reading this subscription's connection while its terminal input is paced (#3681). */
  pause(): void {
    if (this.readyState === WebSocket.OPEN) this.sink.pauseReading?.();
  }

  resume(): void {
    this.sink.resumeReading?.();
  }

  /** The heartbeat's ping: the control connection has its own, so this one answers for it. */
  ping(): void {
    if (this.readyState === WebSocket.OPEN) queueMicrotask(() => this.emit('pong'));
  }

  close(code?: number, reason?: string): void {
    this.finish(code ?? 1000, reason ?? '', true);
  }

  terminate(): void {
    this.finish(1006, '', true);
  }

  /** `tell`: let the subscriber hear why (it didn't end on its side). */
  finish(code: number, reason: string, tell: boolean): void {
    if (this.readyState !== WebSocket.OPEN) return;
    this.readyState = WebSocket.CLOSED;
    wss?.clients.delete(this as unknown as WebSocket);
    if (tell) this.sink.end(code === PEER_REVOKED_CLOSE_CODE ? 'authorization_revoked' : 'closed');
    this.emit('close', code, Buffer.from(reason));
  }
}

/** Starts serving `principal` this machine's /ws stream as a virtual client. Null if there's no stream to serve. */
function subscribeReverse(principal: AnnexPrincipal, sink: annexControl.SubscriptionSink, snapshotVersions?: SnapshotVersions, features: readonly string[] = []): annexControl.SubscriptionHandle | null {
  const server = wss;
  if (!server || !tlsServer || principal.via !== 'reverse') return null;
  const selected = negotiateSnapshotVersion(snapshotVersions);
  if (selected === null) {
    sink.send(JSON.stringify({ type: 'snapshot:incompatible', payload: SNAPSHOT_VERSIONS }));
    return null;
  }
  const subscriber = new ReverseSubscriber(sink);
  const ws = subscriber as unknown as WebSocket;
  // As the subscriber's own mTLS socket would be registered on upgrade: never a phone, never a locking client.
  wsAuthTypes.set(ws, 'mtls');
  wsClientKinds.set(ws, 'desktop');
  wsPeerFingerprints.set(ws, principal.fingerprint);
  wsPeerPins.set(ws, principal.pin);
  wsPeerIncarnations.set(ws, pairingIncarnationNow(principal.fingerprint));
  wsSnapshotVersions.set(ws, selected);
  wsApprovalFeatures.set(ws, features);
  if (features.includes(ANNEX_STREAM_SCOPE_FEATURE)) streamScopeRequested.add(ws);
  reverseSockets.add(ws);
  annexPeers.updateLastSeen(principal.fingerprint);
  server.clients.add(ws);
  appLog('core:annex', 'info', 'Reverse subscription started', { meta: { peerFingerprint: principal.fingerprint } });
  server.emit('connection', ws);
  return {
    close: () => subscriber.finish(1000, 'unsubscribed', false),
    // The same /ws handler a direct socket's frames go to, for this virtual client (P5). It checks the
    // subscriber again (socketStillPaired, as reverse), the mTLS control gate, sizes and shell ownership.
    receive: (frame) => { if (subscriber.readyState === WebSocket.OPEN) runWsFrame(ws, frame); },
  };
}

const controlTarget: annexControl.ControlTarget = {
  isPairingRecoveryRequest: request => request.method === 'POST' && resolveAnnexHttpRoute(request.method, request.path)?.responseClass === 'pairing-recovery',
  isGuardedGroupWriteRequest: request => request.method === 'POST' && resolveAnnexHttpRoute(request.method, request.path)?.responseClass === 'guarded-group-write',
  isWatchDisposal: request => request.method === 'DELETE' && resolveAnnexHttpRoute(request.method, request.path)?.handler === handleFileWatchRoute,
  isGuardedPrivateReadRequest: request => resolveAnnexHttpRoute(request.method, request.path)?.handler.privateRead === true,
  isGuardedGroupCallRequest: request => {
    if (request.method !== 'POST' || resolveAnnexHttpRoute(request.method, request.path)?.pattern !== agentCallRoutePattern) return false;
    if (request.encoding === 'base64') {
      if (typeof request.body !== 'string' || request.body.length > Math.ceil(agentCalls.AGENT_CALL_MAX_BYTES / 3) * 4) return true;
      return agentCalls.guardedGroupAgentCallEnvelope(Buffer.from(request.body, 'base64').toString('utf8'));
    }
    return agentCalls.guardedGroupAgentCallEnvelope(request.body);
  },
  clientInfo: localAnnexClientInfo,
  observeClientInfo: rememberAuthenticatedClient,
  // Always as a reverse principal: the direction of the connection never grants anything.
  authorize: (caller) => authorize({ ...caller, via: 'reverse' }, authorizerDeps),
  stillAuthorized: (principal) => principal.via === 'reverse' && stillAuthorized(principal, authorizerDeps),
  dispatch: dispatchReverseRequest,
  subscribe: subscribeReverse,
};

// ---------------------------------------------------------------------------
// WebSocket message handler (Issue 8 — bidirectional)
// ---------------------------------------------------------------------------

const MAX_PTY_INPUT_SIZE = 64 * 1024; // 64KB
/**
 * Largest WebSocket frame accepted (the ws default is 100 MiB). The biggest
 * legitimate message is a legacy clipboard:image: 10 MB of base64 plus its envelope.
 */
export const WS_MAX_PAYLOAD = 11 * 1024 * 1024;

function isReplayFrame(data: string): boolean {
  const { type, seq } = JSON.parse(data) as { type?: string; seq?: unknown };
  return seq !== undefined || type === 'replay:start' || type === 'replay:end';
}

/** Send data over a WebSocket only if the connection is still open. */
function safeSend(ws: WebSocket, data: string): boolean {
  if (ws.readyState === WebSocket.OPEN) {
    const tc = currentRequestTraceparent();
    if (tc) {
      const message = JSON.parse(data);
      // Replay carries the original event context, never this request's context.
      if (!message.replayed) data = JSON.stringify({ ...message, tc });
    }
    data = enforceFrameLimit(data);
    noteFrameSize(data);
    const held = heldFrames.get(ws);
    // A reply can go ahead of the snapshot: a phone has no cursor yet, and takes the snapshot after it.
    // Replay can't, because it carries seqs: it waits with the events it might repeat.
    if (held && !held.retrying && isReplayFrame(data)) holdFrame(held, data);
    else ws.send(data);
    return true;
  }
  return false;
}

const wsTelemetryHandshakes = new WeakMap<WebSocket, ReturnType<typeof telemetryHelloAck>>();
const wsTelemetryPeerServices = new WeakMap<WebSocket, string>();

/**
 * Whether a WebSocket's messages still count: it is open, and its peer is still
 * paired as a controller with the certificate the socket authenticated with. A
 * socket closing after Remove (or a pin change) is never acted on, even if the
 * other end ignores the close.
 */
function socketStillPaired(ws: WebSocket): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (wsAuthTypes.get(ws) !== 'mtls') return true; // Never mTLS, so control is refused below anyway.
  const fingerprint = wsPeerFingerprints.get(ws);
  // Admitted under a pairing that has since ended or been replaced: its frames are not taken.
  if (!admittedPairingCurrent(ws)) return false;
  // `/ws` is only ever opened by the caller, so its frames are direct (#3613). A reverse subscription's
  // virtual client came over a connection this machine opened, so it is checked as reverse (P4).
  return !!fingerprint && authorize({ fingerprint, pin: wsPeerPins.get(ws), via: reverseSockets.has(ws) ? 'reverse' : 'direct' }, authorizerDeps).ok;
}

/** What a frame named, for the reply and log when its handler throws. */
interface WsFrameContext { type?: string; agentId?: string; sessionId?: string }

/**
 * Runs one frame from a paired peer (#4409), for a direct /ws socket and a reverse
 * subscription alike. If its handler throws, the frame is logged by type and a fixed
 * code (never its payload or the error text) and answered with an `error` frame:
 * `host_restarting` while a restart is preparing, `internal_error` otherwise.
 */
/** One input pacer per socket (#3681), made on its first pty:input and closed with the socket. */
const ptyInputPacers = new WeakMap<WebSocket, PtyInputPacer>();

/**
 * Writes one paced pty:input frame at its turn, making every check again
 * immediately before the write with no await in between (#4669, #3681): a frame
 * whose socket lost its pairing or control, whose shell became another
 * controller's, or whose terminal is now a different process, while it waited
 * is not written, and is never written later.
 */
function writePacedPtyInput(ws: WebSocket, frame: PtyInputFrame): void {
  try {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!socketStillPaired(ws) || !controlStillAllowed(ws)) {
      // Nothing else it queued is written either, even before its close arrives.
      closePtyInputPacer(ws);
      ws.close(PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
      return;
    }
    if (isOtherControllersShell(ws, frame.agentId)) {
      sendPtyError(ws, 'pty:input', 'session_not_found', { agentId: frame.agentId });
      return;
    }
    // Pinned to the process it was typed for, as terminal drop pins its reads: input queued
    // before the terminal restarted never reaches the new session. It is dropped quietly,
    // as input to a terminal that has ended always was.
    if (ptyManager.processIdentity(frame.agentId) !== frame.identity) return;
    if (frame.binary) ptyManager.writeBinary(frame.agentId, frame.data);
    else ptyManager.write(frame.agentId, frame.data);
  } catch (err) { // telemetry-exempt: logged by type and code, and answered to the peer, as runWsFrame does
    const code = err instanceof AgentWorkClosedError ? err.code : 'internal_error';
    appLog('core:annex', 'warn', 'WebSocket frame failed', { meta: { type: 'pty:input', code } });
    sendPtyError(ws, 'pty:input', code, { agentId: frame.agentId }, 'pty:input_refused');
  }
}

function ptyInputPacerFor(ws: WebSocket): PtyInputPacer {
  let pacer = ptyInputPacers.get(ws);
  if (pacer && !pacer.closed) return pacer;
  pacer = createPtyInputPacer({
    write: (frame) => writePacedPtyInput(ws, frame),
    refuse: (frame) => sendPtyError(ws, 'pty:input', 'pty:input paced queue is full', { agentId: frame.agentId }, 'pty:input_refused'),
    pause: () => { (ws as { pause?: () => void }).pause?.(); },
    resume: () => { (ws as { resume?: () => void }).resume?.(); },
    paced: (summary) => appLog('core:annex', summary.paused || summary.refused > 0 ? 'info' : 'debug', 'Paced remote terminal input', { meta: summary }),
  });
  ptyInputPacers.set(ws, pacer);
  return pacer;
}

/** The socket closed: drop its waiting input and timer so nothing is written after. */
function closePtyInputPacer(ws: WebSocket): void {
  ptyInputPacers.get(ws)?.close();
  ptyInputPacers.delete(ws);
}

function runWsFrame(ws: WebSocket, data: string): void {
  const frame: WsFrameContext = {};
  try {
    handleWsMessage(ws, data, frame);
  } catch (err) { // telemetry-exempt: logged by type and code, and answered to the peer
    const code = err instanceof AgentWorkClosedError ? err.code : 'internal_error';
    appLog('core:annex', 'warn', 'WebSocket frame failed', { meta: { type: frame.type, code } });
    if (frame.type === undefined) return;
    // A failed pty:input carries `code: 'pty:input_refused'`, so a client that keeps its
    // terminal on a refused input (as for the size limit) keeps it here too.
    sendPtyError(ws, frame.type, code, {
      ...(frame.sessionId !== undefined && { sessionId: frame.sessionId }),
      ...(frame.agentId !== undefined && { agentId: frame.agentId }),
    }, frame.type === 'pty:input' ? 'pty:input_refused' : undefined);
  }
}

function handleWsMessage(ws: WebSocket, data: string, frame: WsFrameContext = {}): void {
  if (!socketStillPaired(ws)) {
    if (wsAuthTypes.get(ws) === 'mtls' && ws.readyState === WebSocket.OPEN) {
      ws.close(PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
    }
    return;
  }
  // `tc`: optional W3C traceparent from a controller with telemetry on (spec §7).
  let msg: { type?: string; payload?: Record<string, unknown>; since?: number; epoch?: unknown; tc?: unknown };
  try {
    msg = JSON.parse(data);
  } catch {
    appLog('core:annex', 'warn', 'Malformed JSON in WebSocket message', {
      meta: { bytes: Buffer.byteLength(data) },
    });
    return;
  }

  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
  const type = msg.type;
  if (typeof type === 'string') frame.type = type.slice(0, 64);
  // Optional, authenticated capability handshake. One identity per socket; no resource mutation.
  if (type === 'telemetry:hello') {
    if (wsAuthTypes.get(ws) !== 'mtls') return;
    const peer = parseTelemetryHello(msg.payload);
    if (!peer) return;
    const prior = wsTelemetryHandshakes.get(ws);
    if (prior && (wsTelemetryPeerServices.get(ws) !== peer.serviceName || prior.peerServiceInstanceId !== peer.serviceInstanceId
      || prior.connectionAttemptId !== peer.connectionAttemptId)) return;
    const ack = prior ?? telemetryHelloAck(peer);
    wsTelemetryHandshakes.set(ws, ack);
    wsTelemetryPeerServices.set(ws, peer.serviceName);
    reportClientCounts();
    withRemoteParent(validatedTraceparent(msg.tc), () => tel.flow('clubhouse.annex.command', {
      attrs: handshakeAttributes(ack),
    }, () => {
      rememberAnnexIncidentPhone(peer.serviceName, peer.serviceInstanceId, ack.connectionId);
      rememberAnnexIncidentTrace();
      return safeSend(ws, JSON.stringify({ type: 'telemetry:hello:ack', payload: ack }));
    }), true);
    return;
  }

  // The voice broker's heartbeat: the frame is the envelope's payload, the caller this socket's pairing.
  if (type === 'voice.heartbeat') {
    voiceHeartbeat(ws, msg.payload);
    return;
  }

  if (type === 'mobile:replay') {
    const epoch = mobileCommands.epoch;
    const since = msg.since;
    const events = msg.epoch === epoch && Number.isSafeInteger(since) && since! >= 0 && since! <= eventReplay.getLastSeq()
      ? eventReplay.getEventsSince(since!) : null;
    // Agent cleanup can remove interior events; never claim a partial replay is complete.
    if (events === null || events.length !== eventReplay.getLastSeq() - since!
      || events.some((event, index) => event.seq !== since! + index + 1) || events.some(cannotBeReplayed)) {
      safeSend(ws, JSON.stringify({ type: 'replay:gap', epoch, oldestAvailable: eventReplay.getOldestSeq(), lastSeq: eventReplay.getLastSeq() }));
      return;
    }
    safeSend(ws, JSON.stringify({ type: 'replay:start', epoch, fromSeq: events[0]?.seq ?? since, toSeq: eventReplay.getLastSeq(), count: events.length }));
    for (const event of events) safeSend(ws, JSON.stringify({ type: event.type, payload: event.payload, seq: event.seq, ...(event.tc && { tc: event.tc }), replayed: true }));
    safeSend(ws, JSON.stringify({ type: 'replay:end', epoch }));
    return;
  }

  // --- Replay (available to all authenticated connections) ---
  if (type === 'replay' && typeof msg.since === 'number') {
    const events = eventReplay.getEventsSince(msg.since);

    if (events === null || events.some(cannotBeReplayed)) {
      recordReplay('gap');
      safeSend(ws, JSON.stringify({
        type: 'replay:gap',
        oldestAvailable: eventReplay.getOldestSeq(),
        lastSeq: eventReplay.getLastSeq(),
      }));
      return;
    }

    safeSend(ws, JSON.stringify({
      type: 'replay:start',
      fromSeq: events.length > 0 ? events[0].seq : msg.since,
      toSeq: eventReplay.getLastSeq(),
      count: events.length,
    }));

    let replayed = true;
    for (const event of events) {
      if (!safeSend(ws, JSON.stringify({
        type: event.type,
        payload: event.payload,
        seq: event.seq,
        ...(event.tc && { tc: event.tc }),
        replayed: true,
      }))) {
        replayed = false;
        break;
      }
    }
    recordReplay(replayed ? 'ok' : 'send_failed');

    safeSend(ws, JSON.stringify({ type: 'replay:end' }));
    return;
  }

  // --- Control messages (mTLS-only) ---
  const authType = wsAuthTypes.get(ws);
  const isMtls = authType === 'mtls';

  if (!isMtls && (type === 'pty:input' || type === 'pty:resize' || type === 'pty:spawn-shell' || type === 'pty:reattach-shell' || type === 'pty:close' || type === 'pty:attach' || type === 'agent:spawn' || type === 'agent:wake' || type === 'agent:kill' || type === 'agent:reorder' || type === 'clipboard:image' || type === 'canvas:mutation')) {
    recordControlDenied('ws');
    safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'Control messages require mTLS authentication' } }));
    return;
  }

  const payload = msg.payload || {};
  if (typeof type === 'string' && type.startsWith('pty:') && typeof payload === 'object') {
    if (typeof payload.agentId === 'string') frame.agentId = payload.agentId;
    if (typeof payload.sessionId === 'string') frame.sessionId = payload.sessionId;
  }
  const traceparent = wsTraceparent(type, msg.tc);
  const handshake = isMtls ? wsTelemetryHandshakes.get(ws) : undefined;
  if (handshake && traceparent) rememberAnnexIncidentPhone(wsTelemetryPeerServices.get(ws) ?? '', handshake.peerServiceInstanceId, handshake.connectionId);

  switch (type) {
    case 'pty:input': {
      const agentId = payload.agentId as string;
      // `binary` is one byte per character (xterm's onBinary, e.g. legacy mouse reports). It stands in for
      // `data`, so a desktop that doesn't know it ignores the message instead of UTF-8 encoding the bytes (#4669).
      const binary = payload.data === undefined && payload.binary !== undefined;
      const inputData = (binary ? payload.binary : payload.data) as string;
      if (!agentId || typeof inputData !== 'string') break;
      // eslint-disable-next-line no-control-regex -- Binary PTY input must contain only single-byte code points before it is forwarded.
      if (binary && !/^[\x00-\xff]*$/.test(inputData)) break;
      if (inputData.length > MAX_PTY_INPUT_SIZE) {
        sendPtyError(ws, 'pty:input', 'pty:input data exceeds 64KB limit', { agentId });
        break;
      }
      if (isOtherControllersShell(ws, agentId)) {
        sendPtyError(ws, 'pty:input', 'session_not_found', { agentId });
        break;
      }
      // Paced per socket (#3681): written now if within budget, else in order as it refills.
      ptyInputPacerFor(ws).submit({ agentId, data: inputData, binary, identity: ptyManager.processIdentity(agentId) });
      break;
    }

    case 'pty:resize': {
      const agentId = payload.agentId as string;
      const cols = payload.cols as number;
      const rows = payload.rows as number;
      if (!agentId || typeof cols !== 'number' || typeof rows !== 'number') break;
      if (isOtherControllersShell(ws, agentId)) {
        sendPtyError(ws, 'pty:resize', 'session_not_found', { agentId });
        break;
      }
      // Whole cells within the remote limits; otherwise the terminal keeps its size.
      if (!isSupportedRemotePtySize({ cols, rows })) {
        sendPtyError(ws, 'pty:resize', 'invalid_size', { agentId });
        break;
      }
      ptyManager.resize(agentId, cols, rows);
      break;
    }

    case 'clipboard:image': {
      const agentId = payload.agentId as string;
      const base64 = payload.base64 as string;
      const mimeType = payload.mimeType as string;
      if (typeof agentId !== 'string' || !agentId || typeof base64 !== 'string' || !base64 || typeof mimeType !== 'string' || !mimeType) break;
      // Limit to 10MB of base64 data (~7.5MB raw image)
      if (base64.length > CLIPBOARD_IMAGE_MAX_BASE64) {
        safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'clipboard:image data exceeds 10MB limit' } }));
        break;
      }
      // Pasting writes into the PTY: another controller's shell is private, as for pty:input (#3613).
      if (isOtherControllersShell(ws, agentId)) {
        sendPtyError(ws, 'clipboard:image', 'session_not_found', { agentId });
        break;
      }
      const refused = handleClipboardImage(agentId, base64, mimeType);
      if (refused) safeSend(ws, JSON.stringify({ type: 'error', payload: refused }));
      break;
    }

    case 'pty:spawn-shell': {
      withLifecycleSlot(ws, 'pty:spawn-shell', () => handleSpawnShellWs(ws, payload).catch((err) => {
        appLog('core:annex', 'error', 'pty:spawn-shell failed', {
          meta: { projectId: payload.projectId, error: err instanceof Error ? err.message : String(err) },
        });
        sendPtyError(ws, 'pty:spawn-shell', 'internal_error', typeof payload.sessionId === 'string' ? { sessionId: payload.sessionId } : {});
      }));
      break;
    }

    case 'pty:close': {
      handleCloseShellWs(ws, payload);
      break;
    }

    case 'pty:reattach-shell': {
      withLifecycleSlot(ws, 'pty:reattach-shell', () => handleReattachShellWs(ws, payload).catch((err) => {
        appLog('core:annex', 'error', 'pty:reattach-shell failed', {
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
        sendReattachError(ws, 'internal_error', typeof payload.sessionId === 'string' ? payload.sessionId : undefined);
      }), { code: 'busy', ...(typeof payload.sessionId === 'string' && { sessionId: payload.sessionId }) });
      break;
    }

    case 'pty:attach': {
      handleAttachWs(ws, payload).catch((err) => {
        appLog('core:annex', 'error', 'pty:attach failed', {
          meta: { agentId: payload.agentId, error: err instanceof Error ? err.message : String(err) },
        });
        sendPtyError(ws, 'pty:attach', 'internal_error', typeof payload.agentId === 'string' ? { agentId: payload.agentId } : {});
      });
      break;
    }

    case 'agent:spawn': {
      const projectId = payload.projectId as string;
      const prompt = payload.prompt as string;
      if (!projectId || !prompt) break;
      // Reuse the quick agent spawn logic
      withLifecycleSlot(ws, 'agent:spawn', () => findProjectById(projectId).then((project) => {
        if (!project) {
          safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'project_not_found' } }));
          return;
        }
        // The lookup awaited: nothing starts for a controller that lost its access meanwhile (#3613).
        if (!controlStillAllowed(ws)) {
          safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'authorization_revoked' } }));
          return;
        }
        return annexCommandFlow(traceparent, () => handleSpawnQuickAgentWs(ws, project, payload));
      }).catch((err) => {
        appLog('core:annex', 'error', 'agent:spawn lookup failed', {
          meta: { projectId, error: err instanceof Error ? err.message : String(err) },
        });
        safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'internal_error' } }));
      }));
      break;
    }

    case 'agent:wake': {
      const agentId = payload.agentId as string;
      if (!agentId) break;
      withLifecycleSlot(ws, 'agent:wake', () => annexCommandFlow(traceparent, () => handleWakeAgentWs(ws, agentId, {
        resume: !!payload.resume,
        mission: payload.mission as string | undefined,
        model: payload.model as string | undefined,
      })));
      break;
    }

    case 'agent:kill': {
      const agentId = payload.agentId as string;
      if (!agentId) break;
      withLifecycleSlot(ws, 'agent:kill', () => annexCommandFlow(traceparent, () => handleKillAgentWs(ws, agentId)));
      break;
    }

    case 'canvas:mutation': {
      // Apply canvas mutation server-side and broadcast the result directly
      // to controller clients.  Also forward to the local renderer so its
      // in-memory store stays in sync (this is the path that previously was
      // the *only* path, but it fails when the renderer's canvas store for
      // the target project isn't loaded).
      const projectId = payload.projectId as string;
      const canvasId = payload.canvasId as string;
      const scope = (payload.scope as string) || 'project';
      const mutation = payload.mutation as Record<string, unknown>;
      if (!canvasId || !mutation) break;

      // Server-side: read → apply → write → broadcast. The local renderer is synced only once the
      // mutation is accepted: committed here, or (nothing written here, e.g. an app canvas) still
      // allowed now, after the awaits. A refused mutation never reaches the renderer.
      applyCanvasMutationServerSide(projectId, canvasId, mutation, controlFence(ws)).then((outcome) => {
        if (outcome === 'not_written' && !controlStillAllowed(ws)) throw new Error('authorization_revoked');
        broadcastToAllWindows(IPC.WINDOW.REQUEST_CANVAS_MUTATION, canvasId, scope, mutation, projectId);
        broadcastSnapshotRefresh();
      }).catch((err) => {
        const message = err instanceof Error ? err.message : 'canvas_mutation_failed';
        appLog('core:annex', 'error', 'Canvas mutation failed server-side', {
          meta: { projectId, canvasId, mutationType: mutation.type, error: message },
        });
        safeSend(ws, JSON.stringify({
          type: 'canvas:mutation:error',
          payload: { projectId, canvasId, mutationType: mutation.type, message },
        }));
      });
      break;
    }

    case 'agent:reorder': {
      const projectId = payload.projectId as string;
      const orderedIds = payload.orderedIds as string[];
      if (!projectId || !Array.isArray(orderedIds)) break;
      findProjectById(projectId).then((project) => {
        if (!project) {
          safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'project_not_found' } }));
          return;
        }
        // Access is checked again inside the reorder, after its read and right before the new
        // order is accepted: nothing is reordered for a controller that lost its access meanwhile.
        agentConfig.reorderDurable(project.path, orderedIds, controlFence(ws)).then(() => {
          broadcastSnapshotRefresh();
          safeSend(ws, JSON.stringify({ type: 'agent:reorder:ack', payload: { projectId } }));
        }).catch((err) => {
          const revoked = err instanceof Error && err.message === 'authorization_revoked';
          safeSend(ws, JSON.stringify({ type: 'error', payload: { message: revoked ? 'authorization_revoked' : 'reorder_failed' } }));
        });
      }).catch((err) => {
        appLog('core:annex', 'error', 'agent:reorder lookup failed', {
          meta: { projectId, error: err instanceof Error ? err.message : String(err) },
        });
        safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'internal_error' } }));
      });
      break;
    }
  }
}

// WS-based quick agent spawn (mirrors HTTP handler)
async function handleSpawnQuickAgentWs(
  ws: WebSocket,
  project: Awaited<ReturnType<typeof findProjectById>> & {},
  payload: Record<string, unknown>,
): Promise<void> {
  const prompt = payload.prompt as string;
  const parentAgentId = payload.parentAgentId as string | null;
  try {
    const entry = await startQuickAgent({
      project: { id: project.id, path: project.path },
      prompt,
      model: payload.model as string | undefined,
      orchestrator: (payload.orchestrator as string) || project.orchestrator || 'claude-code',
      freeAgentMode: (payload.freeAgentMode as boolean) ?? false,
      parentAgentId,
      // Checked again inside the spawn, after its own awaits and just before the runtime is created (#3613).
      beforeCreate: controlFence(ws),
    });
    safeSend(ws, JSON.stringify({ type: 'agent:spawn:ack', payload: { id: entry.id, name: entry.name, status: 'starting' } }));
  } catch (err) {
    // telemetry-exempt: the controller is told the start failed
    appLog('core:annex', 'warn', 'Annex quick agent spawn failed', { meta: boundedErrorMeta(err) });
    safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'spawn_failed' } }));
  }
}

async function stopAgentForAnnex(agentId: string, projectPath: string, orchestrator?: string, plainShell = false, beforeStop?: () => void): Promise<void> {
  await killAgent(agentId, projectPath, orchestrator, 'user', {
    waitForExit: true, throwOnFailure: true, ...(plainShell ? { exitCommand: 'exit\r' } : {}), ...(beforeStop && { beforeStop }),
  });
  if (isAgentRunning(agentId)) throw new Error('agent_still_running');
}

async function handleKillAgentWs(ws: WebSocket, agentId: string): Promise<void> {
  // Another controller's shell is private: it can't be stopped from here, as it can't be typed into (#3613),
  // and it's answered after the same lookup, exactly as an unknown id, so the answer doesn't say it exists (#3843).
  const foreign = isOtherControllersShell(ws, agentId);
  try {
    const info = await findAgentAcrossProjects(agentId);
    // Quick agents have no durable config; their running registration carries
    // the same project/provider identity used by the main-process stop path.
    const registration = agentRegistry.get(agentId);
    const shellCwd = ptyManager.getShellCwd(agentId);
    const projectPath = foreign ? undefined : info?.project.path || registration?.projectPath || shellCwd;
    if (!projectPath) {
      safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'agent_not_found' } }));
      return;
    }
    // The lookup awaited: the controller may have lost its access, or the shell another controller's, meanwhile.
    if (!controlStillAllowed(ws) || isOtherControllersShell(ws, agentId)) {
      safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'authorization_revoked' } }));
      return;
    }
    // Checked again inside the stop, after its own awaits and just before it acts (#3613).
    await stopAgentForAnnex(agentId, projectPath, registration?.orchestrator || info?.config.orchestrator, shellCwd !== undefined, controlFence(ws));
    safeSend(ws, JSON.stringify({ type: 'agent:kill:ack', payload: { agentId } }));
  } catch (err) {
    appLog('core:annex', 'warn', 'Failed to stop remote agent', {
      meta: { agentId, error: err instanceof Error ? err.message : String(err) },
    });
    safeSend(ws, JSON.stringify({ type: 'error', payload: { message: err instanceof Error ? err.message : 'stop_failed' } }));
  }
}

// WS-based agent wake (mirrors HTTP handler)
async function handleWakeAgentWs(
  ws: WebSocket,
  agentId: string,
  options: { resume?: boolean; mission?: string; model?: string },
): Promise<void> {
  const agentInfo = await findAgentAcrossProjects(agentId);
  if (!agentInfo) {
    safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'agent_not_found' } }));
    return;
  }
  // The lookup awaited: nothing wakes for a controller that lost its access meanwhile (#3613).
  if (!controlStillAllowed(ws)) {
    safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'authorization_revoked' } }));
    return;
  }
  if (isAgentRunning(agentId)) {
    safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'agent_already_running' } }));
    return;
  }

  // Guard: clean up stale registry entry from crashed spawn
  const existingRegistration = agentRegistry.get(agentId);
  if (existingRegistration) {
    appLog('core:annex', 'warn', 'Stale agent registration found during WS wake — cleaning up before respawn', {
      meta: { agentId, existingRegistration: { projectPath: existingRegistration.projectPath, runtime: existingRegistration.runtime } },
    });
    agentRegistry.untrack(agentId);
  }

  const { config, project } = agentInfo;
  const agentModel = options.model || config.model;
  const cwd = config.worktreePath || project.path;

  appLog('core:annex', 'info', 'Waking durable agent (WS)', {
    meta: {
      agentId,
      agentName: config.name,
      projectId: project.id,
      cwd,
      model: agentModel || 'default',
      orchestrator: config.orchestrator || 'default',
      resume: options.resume,
    },
  });

  try {
    await spawnAgent({
      agentId: config.id, projectPath: project.path, cwd,
      kind: 'durable', model: agentModel, mission: options.mission,
      orchestrator: config.orchestrator, freeAgentMode: config.freeAgentMode,
      resume: !!options.resume && !!config.lastSessionId,
      sessionId: options.resume ? config.lastSessionId : undefined,
      // Checked again inside the spawn, after its own awaits and just before the runtime is created (#3613).
      beforeCreate: controlFence(ws),
    });

    appLog('core:annex', 'info', 'Agent spawn completed successfully (WS)', {
      meta: { agentId, agentName: config.name },
    });

    noteAgentActivity(config.id);
    broadcastAndBuffer('agent:woken', { agentId: config.id, source: 'annex-v2' });

    // Wait for the agent to be registered as running before refreshing the
    // snapshot.  Matches the HTTP handler pattern — without this, the snapshot
    // arrives before the agent is registered, causing controllers to see
    // agents stuck in "sleeping" state.
    await waitForAgentRunning(config.id);
    broadcastSnapshotRefresh();
    safeSend(ws, JSON.stringify({ type: 'agent:wake:ack', payload: { agentId: config.id, status: 'starting' } }));
  } catch (err) {
    appLog('core:annex', 'error', 'Failed to wake agent (WS)', {
      meta: { agentId, agentName: config.name, error: err instanceof Error ? err.message : String(err) },
    });
    safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'wake_failed' } }));
  }
}

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

/** Time allowed for a request's headers, and for the whole request including its body (a phone image upload included). */
const ANNEX_HEADERS_TIMEOUT_MS = 20_000;
const ANNEX_REQUEST_TIMEOUT_MS = 60_000;

const HTTP_STATUS_TEXT: Record<number, string> = { 401: 'Unauthorized', 403: 'Forbidden', 503: 'Service Unavailable' };

/** Answers a WebSocket upgrade with a JSON error, the same body REST gives, then closes. */
function refuseUpgrade(socket: import('net').Socket, status: 401 | 403 | 503, body: Record<string, unknown>): void {
  const json = JSON.stringify(body);
  socket.once('finish', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${HTTP_STATUS_TEXT[status]}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: close\r\n\r\n${json}`);
}

const TLS_UNAVAILABLE = {
  error: 'tls_unavailable',
  message: 'Annex could not start its secure server, so nothing is served. Restart Clubhouse, or reset Annex in Settings.',
};

/** The main port when TLS couldn't start: every request and upgrade gets 503, so nothing goes over plain HTTP. */
function handleTlsUnavailable(req: http.IncomingMessage, res: http.ServerResponse): void {
  req.resume();
  sendJson(res, 503, TLS_UNAVAILABLE);
}

function isCurrentServer(server: http.Server | https.Server): boolean {
  return server === tlsServer || server === httpServer || server === pairingServer;
}

function trackServer(server: http.Server | https.Server): void {
  const generation = serverGeneration;
  // Keep this server-owned listener after close: an OS bind error may already be queued.
  server.on('error', (err: NodeJS.ErrnoException) => {
    const current = generation === serverGeneration && isCurrentServer(server);
    appLog('core:annex', current ? 'warn' : 'debug', 'Annex listener error', {
      meta: { error: err.message, ...(err.code && { code: err.code }), generation, current },
    });
  });
  server.on('connection', (socket) => {
    if (!isCurrentServer(server)) {
      socket.destroy();
      return;
    }
    incomingSockets.add(socket);
    socket.once('close', () => incomingSockets.delete(socket));
  });
}

export function start(): void {
  void startServer();
}

export class AnnexStartFailure extends Error {
  constructor(readonly cause: unknown, private readonly generation: number, private readonly interrupted: boolean) {
    super(cause instanceof Error ? cause.message : 'Annex secure listener startup failed.');
    this.name = 'AnnexStartFailure';
  }

  wasSuperseded(): boolean {
    return this.interrupted || serverGeneration !== this.generation;
  }
}

/** MCP settings changes require actual secure readiness, not a scheduled listen. */
export async function startVerified(): Promise<void> {
  const generation = serverGeneration + 1;
  try { await startServer(true); }
  catch (err) {
    const interrupted = serverGeneration !== generation;
    if (!interrupted) stop();
    throw new AnnexStartFailure(err, generation + (interrupted ? 0 : 1), interrupted);
  }
}

// expectedHost is computed by an admitted main-process caller from its owned committed settings/profile.
// This predicate confirms only listener ownership/readiness, never caller authority or peer reachability.
export function captureSecureListenerReadiness(expectedHost: string): () => boolean {
  const generation = serverGeneration;
  const main = tlsServer, pairing = pairingServer;
  const mainPort = serverPort, pairPort = pairingPort, host = boundHost;
  const wasReady = !!main && !!pairing && main.listening && pairing.listening
    && mainPort > 0 && pairPort > 0 && host.length > 0 && host === expectedHost;
  return () => wasReady && generation === serverGeneration
    && main === tlsServer && pairing === pairingServer && main.listening && pairing.listening
    && serverPort === mainPort && pairingPort === pairPort && boundHost === host;
}

/** Opt-in verified attempt; default start()/startVerified() callers remain unchanged. */
export async function startVerifiedWithReceipt(expectedHost: string): Promise<() => boolean> {
  if (typeof expectedHost !== 'string' || !expectedHost) throw new TypeError('Invalid Annex expected listener host.');
  const starting = startVerified();
  // startVerified invokes startServer synchronously before its first await.
  const generation = serverGeneration;
  const main = tlsServer, pairing = pairingServer;
  await starting; // Existing strict readiness and owned failure cleanup, unchanged.
  if (generation !== serverGeneration || main !== tlsServer || pairing !== pairingServer) {
    throw new AnnexStartFailure(new Error('Annex listener attempt was superseded before confirmation.'), generation, true);
  }
  if (boundHost !== expectedHost) {
    // The current profile may belong to a newer committed writer outside settingsWrites.
    // Identity/generation alone never authorize stopping it. Do not refresh expectedHost.
    throw new AnnexStartFailure(new Error('Annex expected listener profile changed before confirmation.'), generation, true);
  }
  const current = captureSecureListenerReadiness(expectedHost);
  if (!current()) {
    // No await between identity/generation check and cleanup. Retire only this still-owned attempt.
    stop();
    throw new AnnexStartFailure(new Error('Annex owned secure listeners were not ready at confirmation.'), generation + 1, false);
  }
  return current;
}

function startServer(strict = false): Promise<void> {
  reclaimTerminalDropStorage();
  if (tlsServer || httpServer) {
    appLog('core:annex', 'debug', 'Annex server start() called but already running');
    if (strict) throw new Error('Annex is already starting or running; secure readiness for this change cannot be confirmed.');
    return Promise.resolve();
  }
  serverGeneration++;

  appLog('core:annex', 'info', 'Annex server starting...');
  const serverStartMs = Date.now();
  const networkProfile = annexNetworkProfile(process.env, annexSettings.getSettings().loopbackOnly);
  boundHost = networkProfile.host;

  // Generate identity on first enable (lazy creation)
  const identity = annexIdentity.getOrCreateIdentity();
  appLog('core:annex', 'info', 'Annex identity ready', {
    meta: { fingerprint: identity.fingerprint },
  });

  rotatePin('start', false);

  // --- Pairing server (plain HTTP): identity hint only; pairing itself is on the TLS port ---
  pairingServer = http.createServer(handlePairingRequest);
  trackServer(pairingServer);

  // --- Main server (TLS with mTLS) ---
  let tlsOptions: tls.TlsOptions;
  try {
    tlsOptions = annexTls.createTlsServerOptions(identity);
    const createdTlsServer = https.createServer(tlsOptions, (req, res) => {
      if (!isCurrentServer(createdTlsServer)) {
        req.socket.destroy();
        return;
      }
      return handleRequest(req, res);
    });
    tlsServer = createdTlsServer;
    // Bound how long a request may take to arrive, so none can be held open indefinitely.
    tlsServer.headersTimeout = ANNEX_HEADERS_TIMEOUT_MS;
    tlsServer.requestTimeout = ANNEX_REQUEST_TIMEOUT_MS;
  } catch (err) {
    appLog('core:annex', 'error', 'TLS server creation failed; Annex will not serve anything until it can start securely', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
    tlsServer = null;
    if (strict) throw err;
    recordTlsFallback();
  }

  // Without TLS the main port only says so: no authenticated route or WebSocket is served over plain HTTP.
  const mainServer = tlsServer || http.createServer(handleTlsUnavailable);
  if (!tlsServer) {
    httpServer = mainServer as http.Server;
  }
  trackServer(mainServer);

  const websocketServer = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD });
  wss = websocketServer;

  // WebSocket upgrade handler for the main server
  mainServer.on('upgrade', (req: http.IncomingMessage, socket: any, head: Buffer) => {
    if (!isCurrentServer(mainServer)) {
      socket.destroy();
      return;
    }
    if (!tlsServer) {
      refuseUpgrade(socket, 503, TLS_UNAVAILABLE);
      return;
    }
    const urlObj = new URL(req.url || '/', `http://${req.headers.host}`);

    const forNetwork = networkChannel.isNetworkUpgrade(urlObj.pathname);
    const forControl = annexControl.isControlUpgrade(urlObj.pathname);
    if (urlObj.pathname !== '/ws' && !forNetwork && !forControl) {
      socket.destroy();
      return;
    }

    // Defense-in-depth: reject WebSocket upgrades from unexpected origins
    // (DNS rebinding mitigation — complements mTLS + token auth)
    const origin = req.headers.origin || '';
    if (origin && !/^(file:\/\/|https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/.test(origin)) {
      appLog('core:annex', 'warn', 'WebSocket upgrade rejected — invalid origin', {
        meta: { origin, remoteAddress: req.socket.remoteAddress },
      });
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    // The Annex Network channel (#3060): membership only, from a pinned peer of either role.
    if (forNetwork) {
      // A pairing that connects here first counts as connected, like one on /ws.
      networkChannel.handleNetworkUpgrade(req, socket, head, (fp) => { awaitingFirstConnection.delete(fp); });
      return;
    }

    // The desktop control connection (#3613 P3): only an active desktop member, pinned.
    if (forControl) {
      annexControl.handleControlUpgrade(req, socket, head);
      return;
    }

    // Same check as REST: a paired controller's pinned certificate, nothing else.
    const auth = authenticatePeer(socket);
    if (isRefusal(auth)) {
      logRefusedPeer('ws', auth, req.socket.remoteAddress);
      refuseUpgrade(socket, auth.status, { error: auth.error, message: auth.message });
      return;
    }
    const authType: WsAuthType = 'mtls';
    const peerFingerprintForWs = auth.fingerprint;
    rememberClientHeader(req, peerFingerprintForWs, auth.principal.pin);
    annexPeers.updateLastSeen(auth.fingerprint);

    appLog('core:annex', 'info', 'WebSocket upgrade accepted', {
      meta: { authType, peerFingerprint: peerFingerprintForWs, remoteAddress: req.socket.remoteAddress },
    });

    const snapshotOffer = snapshotVersionsFromQuery(urlObj.searchParams);
    const selected = negotiateSnapshotVersion(snapshotOffer);
    websocketServer.handleUpgrade(req, socket, head, (ws) => {
      // The owner's one error listener, before any early close: a receive or close fault is
      // logged here by class, and the 'close' handlers do the cleanup.
      ws.on('error', (err) => {
        appLog('core:annex', 'debug', 'Annex WebSocket error', { meta: { code: classifyConnectionError(err) } });
      });
      if (selected === null) {
        ws.send(JSON.stringify({ type: 'snapshot:incompatible', payload: SNAPSHOT_VERSIONS }));
        ws.close(1002, 'incompatible_snapshot_version');
        return;
      }
      if (urlObj.searchParams.get('streamScope') === '1') streamScopeRequested.add(ws);
      wsSnapshotVersions.set(ws, selected);
      wsApprovalFeatures.set(ws, approvalFeatures(urlObj.searchParams.get('approvalFeatures')));
      wsAuthTypes.set(ws, authType);
      if (urlObj.searchParams.get('iconRefs') === '1') wsIconRefs.add(ws);
      const clientKind = urlObj.searchParams.get('client');
      if (clientKind === 'mobile' || clientKind === 'desktop') wsClientKinds.set(ws, clientKind);
      wsPeerFingerprints.set(ws, peerFingerprintForWs);
      wsPeerPins.set(ws, auth.principal.pin);
      wsPeerIncarnations.set(ws, pairingIncarnationNow(peerFingerprintForWs));
      statusConnections.set(ws, { epoch: ++nextStatusConnection, connectedAt: new Date().toISOString(), transport: annexTransport(req.socket.remoteAddress), host: req.socket.remoteAddress, port: req.socket.remotePort });
      observeInboundEventSocket(ws, peerFingerprintForWs);
      websocketServer.emit('connection', ws, req);
    });
  });

  wss.on('headers', (headers) => { headers.push(`X-Clubhouse-Server: ${serializeAnnexClientHeader(localAnnexClientInfo())}`); });

  wss.on('connection', async (ws) => {
    // Each client owns its ping deadline, including reverse subscriptions.
    const heartbeat = socketLiveness({
      intervalMs: SERVER_HEARTBEAT_INTERVAL_MS,
      pongTimeoutMs: SERVER_HEARTBEAT_INTERVAL_MS,
      unref: false,
      ping: () => {
        try { ws.ping(); } catch { // telemetry-exempt: the failed socket is terminated
          heartbeat.stop();
          ws.terminate();
        }
      },
      onDead: () => {
        appLog('core:annex', 'info', 'Heartbeat: terminating unresponsive WebSocket client');
        ws.terminate();
      },
    });
    wsLiveness.set(ws, heartbeat);
    ws.on('pong', () => { heartbeat.markAlive(); });
    heartbeat.start();

    // Nothing reaches this socket until its snapshot has. Events from here on come after it,
    // so its cursor is this seq: the build reads state later, and an event it already
    // reflects arriving again is safe, where one lost between the read and the cursor isn't.
    // Taken fresh for every connection, whichever build serves it: that's also how a phone gets
    // past a frame it can't receive, so it must never come from an earlier connection or build.
    heldFrames.set(ws, { frames: [], bytes: 0, retrying: false, cursor: eventReplay.getLastSeq() });
    firstSnapshotWaiters.add(ws);

    // wsAuthTypes is set synchronously in handleUpgrade before 'connection' fires — safe to read here.
    const authType = wsAuthTypes.get(ws);
    reportClientCounts();

    // Broadcast lock state immediately when mTLS controller connects — before the async
    // buildSnapshot() so the satellite UI locks without waiting for snapshot I/O to complete.
    // A fellow Annex Network member doesn't lock this screen (#3061): members connect to
    // each other all the time, and each is used as one machine.
    const lockPeer = authType === 'mtls' ? findPairedPeer(wsPeerFingerprints.get(ws) ?? '') : undefined;
    // A phone that's a member is still a phone in someone's hand: it locks, as before (#3062).
    if (authType === 'mtls' && (lockPeer?.role !== 'member' || lockPeer.kind === 'phone')) lockingSockets.add(ws);
    if (lockingSockets.has(ws)) {
      const fingerprint = wsPeerFingerprints.get(ws);
      const peer = lockPeer;
      // Track the latest connecting controller as lock owner.
      sessionPauseOwner = fingerprint || null;
      broadcastToAllWindows(IPC.ANNEX.LOCK_STATE_CHANGED, {
        locked: true,
        // The same rule as at pairing, for a pairing saved before it or after this machine was renamed (#2442).
        controllerAlias: peer?.alias
          ? pairedDeviceAlias(peer.alias, annexSettings.getSettings(), peer.kind === 'phone' || /phone|pad|tablet|mobile/i.test(peer.icon ?? ''), fingerprint, false)
          : 'Remote Controller',
        controllerIcon: peer?.icon || '',
        controllerColor: peer?.color || 'indigo',
        controllerFingerprint: fingerprint || '',
        remainingMs: 0,
      });
    }

    // Register close handler before any await so a disconnect during buildSnapshot
    // is handled correctly and never leaves the satellite stuck in locked state.
    ws.on('close', (code) => {
      heartbeat.stop();
      wsLiveness.delete(ws);
      closePtyInputPacer(ws);
      heldFrames.delete(ws);
      firstSnapshotWaiters.delete(ws);
      appLog('core:annex', 'info', 'WebSocket client disconnected', {
        meta: { code },
      });
      reportClientCounts();
      detachShellsFor(ws, code);
      if (lockingSockets.has(ws)) {
        // Check if any other locking connections are still open
        const hasMtlsClient = Array.from(wss?.clients || []).some(
          (client) => client !== ws && client.readyState === WebSocket.OPEN && lockingSockets.has(client),
        );
        // Only release the lock when no mTLS clients remain — a disconnecting
        // controller that "owned" the lock must not unlock while others are
        // still connected (LB-OA-2026-05-01).
        if (releaseMtlsLockIfLastClient(hasMtlsClient)) {
          broadcastToAllWindows(IPC.ANNEX.LOCK_STATE_CHANGED, {
            locked: false,
            remainingMs: 0,
          });
        }
      }
    });

    // Listen for client messages (replay requests). A reverse subscription only receives (#3613 P4):
    // its virtual client gets no path into the /ws handlers at all.
    if (!reverseSockets.has(ws)) {
      ws.on('message', (data) => {
        runWsFrame(ws, data.toString());
      });
    }

    // Send snapshot on connect — async I/O after all event handlers are registered
    sendFirstSnapshot(ws);
  });

  // Subscribe to event bus (clean up any stale listeners first)
  unsubscribeEventBus();
  annexEventBus.setActive(true);
  // The same notices reach every connected peer, including phones. No approval
  // is answered here; this is presentation only.
  unsubNotices = onWindowBroadcast((channel, args) => {
    if (channel === IPC.APP.NOTICE) {
      const notice = args[0] as import('../../shared/one-time-notices').AppNotice;
      if (notice.action?.type === 'action') {
        broadcastAndBuffer('host:notice', { channel: 'actions:notice', args: [notice.action.payload], ...thisMachine(), nextAction: 'Open Actions to review the run.' });
      }
      return;
    }
    if (![IPC.APP.AGENT_ATTENTION, IPC.AGENT.AGENT_WAKE_FAILED,
      IPC.AGENT.AGENT_SLEEP_REASON, IPC.CHAT.RUNTIME_NOTICE].some((allowed) => allowed === channel)) return;
    broadcastAndBuffer('host:notice', { channel, args, ...thisMachine(), nextAction: 'Open the agent to review and respond.' });
  });

  unsubPtyData = annexEventBus.onPtyData((agentId, data, outputSeq) => {
    // A controller's shell is private: only it reads the output, and replay keeps none (#2476).
    // A detached shell's output stays in its PTY buffer for the reattach snapshot (#3843).
    if (detachedShells.has(agentId)) return;
    const shellOwner = shellOwners.get(agentId);
    if (shellOwner) {
      safeSend(shellOwner, JSON.stringify({ type: 'pty:data', payload: { agentId, data, ...(outputSeq !== undefined && { outputSeq }) } }));
      return;
    }
    // `outputSeq` lets a controller stitch this onto a /buffer snapshot (#2324).
    broadcastAndBuffer('pty:data', { agentId, data, ...(outputSeq !== undefined && { outputSeq }) });
  });

  unsubChatEvent = onChatEvent(publishAnnexChat, captureInstallationChat);
  const offObservationEvents = onAppEvent(event => {
    if ('agentId' in event && typeof event.agentId === 'string') {
      observePtyAgent(event.agentId);
      // Chat output must retain its captured installation audience above.
      if (getAgentRuntime(event.agentId)?.kind !== 'chat') pushAgentObservation(event.agentId);
    }
  });
  const offObservationAuth = agentRegistry.onAuthChange(agentId => {
    if (hasObservationAudience() && observationDurablePath(agentId)) { observePtyAgent(agentId); pushAgentObservation(agentId); broadcastSnapshotRefresh(); }
  });
  offObservationSources = () => { offObservationEvents(); offObservationAuth(); };


  unsubHookEvent = annexEventBus.onHookEvent((agentId, event) => {
    const prompt = terminalPromptState.get(agentId);
    const detailedStatus = prompt ? { ...prompt, state: 'needs_permission' as const } : hookEventToDetailedStatus(event);
    detailedStatusCache.set(agentId, detailedStatus);
    noteAgentActivity(agentId);
    broadcastAndBuffer('hook:event', { agentId, event, detailedStatus });
    observePtyAgent(agentId);
    // A screen reading has no other event to move a controller's agent row.
    if (detailedStatus.terminalPrompt || event.terminalState) {
      broadcastAndBuffer('agent:status', { agentId, id: agentId, status: 'running', detailedStatus });
    }
  });

  unsubPtyExit = annexEventBus.onPtyExit((agentId, exitCode) => {
    if (endShellClaim(agentId, exitCode)) return;
    detailedStatusCache.delete(agentId);
    permissionQueue.clearForAgent(agentId);
    eventReplay.clearForAgent(agentId);
    const lastActivityAt = noteAgentActivity(agentId);

    broadcastAndBuffer('pty:exit', { agentId, exitCode });

    const tracked = trackedQuickAgents.get(agentId);
    if (tracked) {
      tracked.status = quickAgentExitOutcome(agentId, exitCode);
      broadcastAndBuffer('agent:completed', {
        id: agentId,
        kind: 'quick',
        status: tracked.status,
        exitCode,
        projectId: tracked.projectId,
        parentAgentId: tracked.parentAgentId,
      });
      cancelQuickAgentCleanup(agentId);
      quickAgentCleanupTimers.set(agentId, setTimeout(() => {
        untrackQuickAgent(agentId);
        agentLastActivity.delete(agentId);
      }, 60_000));
    } else {
      // A durable agent asleep: stopped, idle-slept or exited, terminal or chat. The iOS app takes pty:* frames
      // only into its terminal, and the chat events that said so were just dropped from replay, so without this
      // a phone kept showing it awake until the next catalog read.
      ptyObservationListeners.get(agentId)?.();
      ptyObservationListeners.delete(agentId);
      pushAgentObservation(agentId);
      lastChatStatusPush.delete(agentId);
      broadcastAndBuffer('agent:status', {
        id: agentId,
        agentId,
        kind: 'durable',
        status: 'sleeping',
        detailedStatus: null,
        lastActivityAt,
      });
    }
  });

  unsubAgentSpawned = annexEventBus.onAgentSpawned((agentId, kind, projectId, meta) => {
    noteAgentActivity(agentId);
    broadcastAndBuffer('agent:spawned', { id: agentId, kind, projectId, ...meta });
    if (kind === 'durable') { observePtyAgent(agentId); pushAgentObservation(agentId); }
  });

  const offInstallationPermission = permissionQueue.onInstallationPermission(captureInstallationPermission);
  const offPermissionRequest = permissionQueue.onPermissionRequest((permission) => {
    broadcastAndBuffer('permission:request', {
      requestId: permission.requestId,
      ...(permission.chatRequestId && { chatRequestId: permission.chatRequestId }),
      agentId: permission.agentId,
      toolName: permission.toolName,
      toolInput: permission.toolInput,
      message: permission.message,
      timeout: permission.timeoutMs,
      deadline: permission.createdAt + permission.timeoutMs,
      remainingMs: Math.max(0, permission.createdAt + permission.timeoutMs - Date.now()),
    });
  });
  const offPermissionChange = permissionQueue.onChange(() => broadcastSnapshotRefresh());
  unsubPermissionRequest = () => { offInstallationPermission(); offPermissionRequest(); offPermissionChange(); };

  unsubGroupProjectChanged = annexEventBus.onGroupProjectChanged((action, project) => {
    broadcastWs({ type: 'group-project:changed', payload: { action, project } });
  });

  unsubBulletinMessage = annexEventBus.onBulletinMessage((projectId, message) => {
    broadcastWs({ type: 'bulletin:message', payload: { projectId, message } });
  });

  // Beside `bulletin:message`, which phones and older desktops still get: every kind of board change, and rosters (#5470).
  const offBoards = onBoardChanged((ids) => sendGroupChange(BULLETIN_CHANGED_EVENT, ids));
  const offRosters = onRosterChanged((ids) => { void sendRosterChange(ids); });
  unsubGroupChanges = () => { offBoards(); offRosters(); };
  unsubImportChanges = onImportsChanged(sendImportsChanged);

  // Helper starts and disposes waiting on the user (#159) are in the snapshot.
  const offProjectLinks = projectLinksStore().onChange((change) => {
    if (!change.recordsChanged) return;
    broadcastAndBuffer(MOBILE_PROJECT_LINKS_EVENT, snapshotProjectLinks());
    broadcastSnapshotRefresh();
  });
  const offStarts = onStartRequestsChanged(() => broadcastSnapshotRefresh());
  // Clubhouse permission requests (#3205) too, each opened or resolved also as an event, in the order they happened.
  let grantEvents: Promise<void> = Promise.resolve();
  const offGrants = onGrantRequestsChanged((change) => {
    grantEvents = grantEvents.then(async () => {
      if (change.kind === 'added') {
        const request = toMobileGrantRequest(change.request, grantRequestPlaces(await projectStore.list()));
        if (request) broadcastAndBuffer(GRANT_REQUEST_OPENED_EVENT, grantOpenedPayload(request));
      } else {
        broadcastAndBuffer(GRANT_REQUEST_RESOLVED_EVENT, { requestIds: change.requestIds, outcome: change.reason });
      }
    }).catch((err: unknown) => {
      // telemetry-exempt: logged; the snapshot below still carries the change
      appLog('core:annex', 'warn', 'Grant request event failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
    });
    broadcastSnapshotRefresh();
  });
  const offDisposes = onDisposeRequestsChanged(() => broadcastSnapshotRefresh());
  // A project's name, color or image, wherever it changed, or one added or removed. A burst is one snapshot.
  let projectsChangedTimer: ReturnType<typeof setTimeout> | null = null;
  const offProjects = projectStore.onProjectsChanged(() => {
    if (projectsChangedTimer) return;
    projectsChangedTimer = setTimeout(() => {
      projectsChangedTimer = null;
      if (wss && wss.clients.size > 0) broadcastSnapshotRefresh();
    }, PROJECTS_CHANGED_DEBOUNCE_MS);
    projectsChangedTimer.unref?.();
  });
  unsubHelperRequests = () => {
    offProjectLinks();
    offStarts();
    offGrants();
    offDisposes();
    offProjects();
    if (projectsChangedTimer) clearTimeout(projectsChangedTimer);
    projectsChangedTimer = null;
  };

  // Presets or a cell's state changed (#2671): a phone refetches. Never for a quota sample, and no snapshot is built.
  unsubHelperRouting = onHelperRoutingChanged((revision) => broadcastAndBuffer(HELPER_ROUTING_CHANGED_EVENT, { revision }));

  // The Dispatcher turned on or off, or its config changed (#2533): phones add, drop or update it live.
  const dispatcherChangedPayload = (state: ReturnType<typeof getDispatcherState>) => ({ ...dispatcherChange(state), ...dispatcherOffFields(state, dispatcherAgentView) });
  let lastDispatcherChange = JSON.stringify(dispatcherChangedPayload(getDispatcherState()));
  // Progress replaces appUpdate through the replayable event; rebuilding the entire
  // snapshot for each percent makes phones queue unrelated agent/icon data (#3504).
  const initialUpdate = getAppUpdateStatus();
  let lastUpdateState = appUpdateStateKey(initialUpdate);
  let lastUpdateProgress = Math.floor(initialUpdate.downloadProgress);
  unsubAppUpdate = onAppUpdateChanged(() => {
    const next = getAppUpdateStatus();
    const state = appUpdateStateKey(next);
    const progress = Math.floor(next.downloadProgress);
    if (state === lastUpdateState && progress === lastUpdateProgress) return;
    const stateChanged = state !== lastUpdateState;
    lastUpdateState = state;
    lastUpdateProgress = progress;
    broadcastAndBuffer(APP_UPDATE_CHANGED_EVENT, next);
    if (stateChanged) broadcastSnapshotRefresh();
  });
  unsubDispatcher = onDispatcherChanged((state) => {
    const change = dispatcherChangedPayload(state);
    const key = JSON.stringify(change);
    if (key !== lastDispatcherChange) {
      lastDispatcherChange = key;
      broadcastAndBuffer(DISPATCHER_CHANGED_EVENT, change);
    }
    broadcastSnapshotRefresh();
  });

  // Other computers' Dispatchers (#3349): phones show them read-only.
  unsubDispatcherPresence = onDispatcherPresenceChanged(() => broadcastAndBuffer(DISPATCHER_PRESENCE_EVENT, getDispatcherPresence()));

  // Listen for group project registry changes and broadcast them
  unsubGroupProjectRegistry = groupProjectRegistry.onChange(() => {
    // Registry changed — broadcast updated list to all clients
    void groupProjectRegistry.list().then((projects) => {
      broadcastWs({ type: 'group-project:list', payload: { projects } });
    });
  });
  unsubActionSnapshots = onAppEvent((event) => {
    if (event.type === 'actions.changed' && wss && wss.clients.size > 0) broadcastSnapshotRefresh();
  });

  staleEvictionInterval = setInterval(() => {
    eventReplay.evictStale();
    prunePins();
    dropUnconnectedPeers();
  }, 60_000);

  // Shell authorization is swept independently of each client's liveness.
  heartbeatSweep.start();

  // Start both servers
  let mainReady = false;
  let pairingReady = false;

  function publishBonjour() {
    if (!mainReady || !pairingReady) return;
    rememberBoundPorts();
    if (!networkProfile.advertise) {
      broadcastToAllWindows(IPC.ANNEX.STATUS_CHANGED, getStatus());
      return;
    }
    try {
      appLog('core:annex', 'info', 'Creating Bonjour instance for mDNS advertisement...');
      unpublishBonjour();
      // Socket errors are logged, never thrown (#1921). One that can't start is replaced after a pause.
      bonjour = createBonjour('advertise', ({ fatal }) => {
        if (!fatal || republishTimer || !republishBonjour) return;
        republishTimer = setTimeout(() => { republishTimer = null; republishBonjour?.(); }, MDNS_RESTART_DELAY_MS);
        republishTimer.unref?.();
      });
      const settings = annexSettings.getSettings();
      const serviceConfig = {
        name: settings.deviceName,
        type: 'clubhouse-annex',
        port: serverPort,
        txt: {
          v: '2',
          pairingPort: String(pairingPort),
          fingerprint: identity.fingerprint,
        },
      };
      appLog('core:annex', 'info', 'Publishing mDNS service', {
        meta: { name: serviceConfig.name, type: serviceConfig.type, port: serviceConfig.port, pairingPort },
      });
      bonjourService = bonjour.publish(serviceConfig);

      if (bonjourService) {
        bonjourService.on('error', (err: Error) => {
          appLog('core:annex', 'error', 'Bonjour service error after publish', {
            meta: { error: err.message, stack: err.stack },
          });
        });
        bonjourService.on('up', () => {
          markMdnsUp('advertise');
          appLog('core:annex', 'info', 'Bonjour service confirmed UP by mDNS stack');
        });
      }

      appLog('core:annex', 'info', 'mDNS service published (v2)', {
        meta: { name: settings.deviceName, mainPort: serverPort, pairingPort, fingerprint: identity.fingerprint },
      });

      // Broadcast updated status to renderer so UI reflects "Advertising" instead of "Starting..."
      broadcastToAllWindows(IPC.ANNEX.STATUS_CHANGED, getStatus());
    } catch (err) {
      appLog('core:annex', 'error', 'Failed to publish mDNS', {
        meta: { error: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined },
      });
      annexStatusChanged();
    }
  }

  republishBonjour = publishBonjour;
  unsubMembership?.();
  unsubMembership = membership.onMembershipChanged(pushNetworkToPhones);
  // Where this machine can be reached, for its Annex Network hello.
  networkChannel.setReachProvider(() => ({ hosts: advertisedHosts(), port: serverPort }));
  // The control connection (#3613 P3): accepted from members, and opened to them, only while this server serves securely.
  if (tlsServer) {
    annexControl.setInboundAuthority(controlInboundAuthority);
    annexControl.setControlTarget(controlTarget);
  }

  // Reuse last launch's ports so a paired phone can reconnect without re-pairing.
  const lastPorts = annexSettings.getLastPorts();
  const pairing = pairingServer;

  listenerPortsMoved = {};
  const noteMoved = (which: 'main' | 'pairing') => (moved: { preferred: number; bound: number; code: string }) => {
    // Diagnosed only (#3608): whatever holds the port is left alone.
    listenerPortsMoved = { ...listenerPortsMoved, [which]: { preferred: moved.preferred, bound: moved.bound } };
    appLog('core:annex', 'warn', `Annex ${which} port ${moved.preferred} was unavailable; listening on ${moved.bound} instead`, { meta: { code: moved.code } });
  };

  const mainListening = listenPreferringPort(listenServer(mainServer, networkProfile.host), lastPorts.mainPort, noteMoved('main')).then((port) => {
    if (mainServer !== (tlsServer || httpServer)) {
      if (strict) throw new Error('Annex stopped or changed while its main listener was binding.');
      return;
    }
    serverPort = port;
    appLog('core:annex', 'info', `Annex main server listening on ${networkProfile.host}:${serverPort} (${tlsServer ? 'TLS' : 'HTTP'})`);
    mainReady = true;
    if (pairingReady) recordServerStarted(serverStartMs, !!tlsServer);
    publishBonjour();
  }).catch((err) => {
    if (isCurrentServer(mainServer)) {
      appLog('core:annex', 'error', 'Annex main server failed to listen', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
      annexStatusChanged();
    }
    if (strict) throw err;
  });

  const pairingListening = listenPreferringPort(listenServer(pairing, networkProfile.host), lastPorts.pairingPort, noteMoved('pairing')).then((port) => {
    if (pairing !== pairingServer) {
      if (strict) throw new Error('Annex stopped or changed while its pairing listener was binding.');
      return;
    }
    pairingPort = port;
    appLog('core:annex', 'info', `Annex pairing server listening on ${networkProfile.host}:${pairingPort} (HTTP)`);
    pairingReady = true;
    if (mainReady) recordServerStarted(serverStartMs, !!tlsServer);
    publishBonjour();
  }).catch((err) => {
    if (isCurrentServer(pairing)) {
      appLog('core:annex', 'error', 'Annex pairing server failed to listen', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
      annexStatusChanged();
    }
    if (strict) throw err;
  });
  return Promise.all([mainListening, pairingListening]).then(() => {
    if (!strict) return;
    const currentProfile = annexNetworkProfile(process.env, annexSettings.getSettings().loopbackOnly);
    if (mainServer !== tlsServer || pairing !== pairingServer || !tlsServer.listening || !pairing.listening
      || !serverPort || !pairingPort || boundHost !== currentProfile.host || currentProfile.advertise !== networkProfile.advertise) {
      throw new Error('Annex secure listener readiness or network profile changed before confirmation.');
    }
  });
}

function unpublishBonjour(): void {
  markMdnsStopped('advertise');
  if (bonjourService) {
    try { bonjourService.stop?.(); } catch (err) {
      appLog('core:annex', 'debug', 'Failed to stop Bonjour service', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    }
    bonjourService = null;
  }
  if (bonjour) {
    try { bonjour.destroy(); } catch (err) {
      appLog('core:annex', 'debug', 'Failed to destroy Bonjour instance', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    }
    bonjour = null;
  }
}

/**
 * Publishes the mDNS advertisement again, for example after the machine wakes or
 * changes network. Does nothing while the server isn't running or advertising.
 */
export function republishAdvertisement(): void {
  if (republishTimer) clearTimeout(republishTimer);
  republishTimer = null;
  republishBonjour?.();
}

/** A ListenFn for `server`. On error the server is closed, so it can listen again. */
function listenServer(server: http.Server | https.Server, host: string): ListenFn {
  const listenOn = (port: number, address: string) => new Promise<number>((resolve, reject) => {
    if (!isCurrentServer(server)) {
      reject(new Error('Annex server stopped before listen'));
      return;
    }
    let settled = false;
    const settle = (complete: () => void): void => {
      if (settled) return;
      settled = true;
      pendingListens.delete(cancel);
      server.removeListener('error', onError);
      server.removeListener('close', onClose);
      server.removeListener('listening', onListening);
      complete();
    };
    const cancel = () => settle(() => reject(new Error('Annex server stopped while binding')));
    const onClose = () => settle(() => reject(new Error('Annex server closed before listen completed')));
    const onError = (err: Error) => settle(() => {
      server.close(() => reject(err));
    });
    const onListening = () => {
      if (settled) return;
      if (!isCurrentServer(server)) {
        onError(new Error('Annex server stopped while binding'));
        return;
      }
      const addr = server.address();
      if (addr && typeof addr === 'object') settle(() => resolve(addr.port));
      else onError(new Error('Annex server has no address after listen'));
    };
    pendingListens.add(cancel);
    server.once('error', onError);
    server.once('close', onClose);
    try { server.listen(port, address, onListening); }
    catch (err) {
      // telemetry-exempt: onError rejects the pending bind promise; this does not swallow the failure.
      onError(err instanceof Error ? err : new Error(String(err)));
    }
  });
  // Every interface means IPv6 too (#3058): '::' takes IPv4 and IPv6 alike. Where the
  // system has no IPv6, fall back to IPv4 only.
  if (host !== '0.0.0.0') return (port) => listenOn(port, host);
  return async (port) => {
    try {
      return await listenOn(port, '::');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL' && code !== 'EINVAL') throw err;
      appLog('core:annex', 'info', 'No IPv6 here; Annex listens on IPv4 only', { meta: { code } });
      return listenOn(port, host);
    }
  };
}

/** Persist the bound ports for the next launch's listenPreferringPort. */
function rememberBoundPorts(): void {
  const ports = { mainPort: serverPort, pairingPort };
  const last = annexSettings.getLastPorts();
  if (last.mainPort === ports.mainPort && last.pairingPort === ports.pairingPort) return;
  Promise.resolve().then(() => annexSettings.saveLastPorts(ports)).catch((err) => {
    appLog('core:annex', 'warn', 'Failed to remember Annex ports', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  });
}

export function stop(): void {
  resetControllerChatReads();
  clearAgentLookupCache();
  serverGeneration++;
  // Annex off: no paired device keeps a call here, starting or live, and none is authorized until it is on again.
  endAllVoiceCalls();
  fileWatchHost?.dispose(); fileWatchHost = undefined;
  privateStreamScopes.clear();
  for (const cancel of pendingListens) cancel();
  // Unsubscribe from event bus
  unsubscribeEventBus();
  if (refreshFollowUp) clearTimeout(refreshFollowUp);
  refreshFollowUp = null;
  refreshAgain = false;
  refreshWanted = false;
  refreshInFlight = false;
  firstSnapshotWaiters.clear();
  refreshGeneration++;
  abandonedSnapshotReads.clear();
  clearSnapshotBlock();
  if (snapshotOversizeRecheck) clearTimeout(snapshotOversizeRecheck);
  snapshotOversizeRecheck = null;
  if (iconRetryRefresh) clearTimeout(iconRetryRefresh);
  iconRetryRefresh = null;
  iconRetryRefreshes = 0;
  lastLargeFrameLog.clear();
  lastFrameLimitLog.clear();
  lastSnapshotLog = null;
  lastIconBudgetWarning = '';

  if (staleEvictionInterval) {
    clearInterval(staleEvictionInterval);
    staleEvictionInterval = null;
  }

  heartbeatSweep.stop();
  for (const heartbeat of wsLiveness.values()) heartbeat.stop();
  wsLiveness.clear();

  annexEventBus.setActive(false);

  // Controllers' shells end with their connections, which end here, and none waits detached (#3843).
  for (const sessionId of [...detachedShells.keys()]) endDetachedShell(sessionId);
  shellTombstones.clear();
  for (const sessionId of [...shellOwners.keys()]) {
    shellOwners.delete(sessionId);
    shellReservations.delete(sessionId);
    ptyManager.killShell(sessionId);
  }

  // Close all WebSocket clients
  if (wss) {
    for (const client of wss.clients) {
      try { client.close(); } catch (err) {
        appLog('core:annex', 'debug', 'Failed to close WebSocket client during shutdown', {
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    }
    wss.close();
    wss = null;
  }

  networkChannel.setReachProvider(null);
  unsubMembership?.();
  unsubMembership = null;
  // Only the channels this server accepted; ones this machine's client opened are its own.
  networkChannel.closeAll('in');
  // Control connections end with the server, both ways: this machine neither requests nor serves reverse requests without it.
  annexControl.setInboundAuthority(null);
  annexControl.setControlTarget(null);

  // Un-publish mDNS
  republishBonjour = null;
  if (republishTimer) clearTimeout(republishTimer);
  republishTimer = null;
  unpublishBonjour();

  // Close servers
  if (tlsServer) {
    tlsServer.close();
    tlsServer = null;
  }
  if (httpServer) {
    httpServer.close();
    httpServer = null;
  }
  if (pairingServer) {
    pairingServer.close();
    pairingServer = null;
  }
  // server.close() leaves active and incomplete requests alive, including TLS handshakes.
  for (const socket of incomingSockets) {
    const grace = appSettingsShutdownGraceSockets.get(socket);
    if (grace && !socket.destroyed) {
      grace.deferred = true;
      const timer = setTimeout(() => {
        if (!socket.destroyed) socket.destroy();
      }, APP_SETTINGS_SHUTDOWN_GRACE_MS);
      timer.unref?.();
      socket.once('close', () => clearTimeout(timer));
    } else {
      socket.destroy();
    }
  }
  incomingSockets.clear();

  serverPort = 0;
  pairingPort = 0;
  boundHost = '';
  currentPin = '';
  currentPinIssuedAt = 0;
  // Turning Annex off and on in Settings also reopens pairing.
  pinFailures = 0;
  pairingPaused = false;
  if (pinRotationTimer) clearTimeout(pinRotationTimer);
  pinRotationTimer = null;
  spentPins.length = 0;
  expiredPins.length = 0;
  awaitingFirstConnection.clear();
  loggedRefusals.clear();
  detailedStatusCache.clear();
  lastChatStatusPush.clear();
  for (const agentId of quickAgentCleanupTimers.keys()) cancelQuickAgentCleanup(agentId);
  trackedQuickAgents.clear();
  localQuickRuns.clear();
  agentLastActivity.clear();
  eventReplay.reset();
  // Annex transport shutdown does not answer or clear live agent permission requests.
  mobileCommands.reset();
  mobileExecutionPolicies.clear();
  operationReceipts.reset();
  mobileAttachments.reset();
  mobileSessionPeers.clear();
  devicesChanged();
  // Starts already accepted may still be awaiting a driver; stop them on completion.
  for (const starting of mobileStartingAgents.values()) starting.cancelled = true;

  flushPeerObservations();
  appLog('core:annex', 'info', 'Annex server stopped');
}

/** The ports Annex's listeners are bound to right now (#3608); none while it isn't listening. */
export function liveListenerPorts(): { mainPort?: number; pairingPort?: number } {
  return { ...(serverPort > 0 && { mainPort: serverPort }), ...(pairingPort > 0 && { pairingPort }) };
}

export function getStatus(): AnnexStatus & { pairingPort: number; tlsEnabled: boolean; pairingPaused: boolean } {
  const settings = annexSettings.getSettings();
  const identity = annexIdentity.getPublicIdentity();
  const certFingerprint = tlsServer ? annexTls.getCertificateFingerprint() : undefined;
  return {
    ...(peekPeerStoreProblem() && { peerStoreProblem: peekPeerStoreProblem() }),
    advertising: !!bonjourService,
    port: serverPort,
    pin: currentPin,
    connectedCount: wss ? wss.clients.size : 0,
    fingerprint: identity?.fingerprint || '',
    alias: settings.alias,
    icon: settings.icon,
    color: settings.color,
    pairingPort,
    tlsEnabled: !!tlsServer,
    pairingPaused,
    ...(certFingerprint ? { tlsCertificateFingerprint: certFingerprint } : {}),
    ...((listenerPortsMoved.main || listenerPortsMoved.pairing) && { listenerPortsMoved }),
    ...pairingLink(identity?.fingerprint || '', certFingerprint, settings.alias || settings.deviceName),
  };
}

/**
 * The QR pairing link for Annex settings. Phones only pair over TLS, so it is
 * left out until the TLS server is listening; the PIN and ports are read
 * fresh, so each status broadcast carries the current link.
 */
function pairingLink(fingerprint: string, certFingerprint: string | undefined, name: string): Pick<AnnexStatus, 'pairingUrl' | 'pairingHosts'> {
  if (!tlsServer || !certFingerprint || !serverPort) return {};
  const hosts = advertisedHosts();
  const url = buildPairingUrl({ hosts, port: serverPort, fingerprint, certFingerprint, pin: currentPin, name });
  return url ? { pairingUrl: url, pairingHosts: hosts } : {};
}

/**
 * Broadcast a fresh snapshot to all connected WS clients.
 * Call after durable agent config changes (create, delete, rename) so
 * controllers see the update without needing to reconnect.
 */
let refreshInFlight = false;
let refreshAgain = false;
let refreshWanted = false;
let refreshFollowUp: ReturnType<typeof setTimeout> | null = null;
/** Bumped by stop(), so a build still running then can't start another afterwards. */
let refreshGeneration = 0;

/** After a refresh that raced a change, the next waits this long, so a storm of changes can't mean building nonstop. */
const RACED_REFRESH_DELAY_MS = 250;

/** Frames that never change a snapshot's fields. They can come many times a build, so they can't count as a race. */
const OUTPUT_EVENT_TYPES = new Set(['pty:data', 'chat:event', 'frame:omitted']);

/** Everything in appUpdate except download progress, shared by events and snapshot race checks. */
function appUpdateStateKey(value: ReturnType<typeof getAppUpdateStatus>): string {
  return JSON.stringify({ ...value, downloadProgress: 0 });
}

/** Did anything a snapshot shows change since this seq? If the buffer can't say, assume so. */
function snapshotStateChangedSince(seq: number, updateStateBefore: string): boolean {
  const events = eventReplay.getEventsSince(seq);
  return events === null || events.some((event) => {
    // assembleSnapshot samples appUpdate live after the reads. Progress is already
    // current and must not create a 250ms refresh loop on a slow disk (#3504).
    if (event.type === APP_UPDATE_CHANGED_EVENT) {
      return appUpdateStateKey(event.payload as ReturnType<typeof getAppUpdateStatus>) !== updateStateBefore;
    }
    return !OUTPUT_EVENT_TYPES.has(event.type);
  });
}

/**
 * A new snapshot for every socket. One build at a time: changes during it get one
 * more, so a burst costs two builds and an older build can't arrive after a newer
 * one.
 *
 * A phone trusts a snapshot's state up to its `lastSeq`, and replay won't repair
 * what it has already seen. So if something it shows changed during the reads, the
 * snapshot says the seq from before them. A phone that has seen that change drops
 * it as a duplicate, and a follow-up carries everything. With only output in
 * between, nothing is stale, and an older cursor would have every refresh dropped
 * while an agent streams. A refresh changes no state, so it can't cause another
 * on its own: a follow-up needs a real change during the build.
 */
export function broadcastSnapshotRefresh(): void {
  // An explicit refresh covers the state a raced build scheduled for later.
  // Leaving that timer armed can request a redundant build during these reads.
  if (refreshFollowUp) clearTimeout(refreshFollowUp);
  refreshFollowUp = null;
  if (snapshotBlock && Date.now() < snapshotBlock.until) {
    // A failure's retry covers any change. A snapshot too large might fit now, so look, but not often.
    if (snapshotBlock.kind === 'failed') return;
    const wait = snapshotBlock.startedAt + SNAPSHOT_OVERSIZE_RECHECK_MS - Date.now();
    if (wait > 0) {
      snapshotOversizeRecheck ??= setTimeout(() => {
        snapshotOversizeRecheck = null;
        broadcastSnapshotRefresh();
      }, wait);
      snapshotOversizeRecheck.unref?.();
      return;
    }
  }
  refreshWanted = true;
  if (refreshInFlight) {
    refreshAgain = true;
    return;
  }
  startSnapshotBuild();
}

/**
 * The host's one snapshot build: reads never run side by side, however many sockets
 * connect, so what a host does is bounded by itself and not by its phones. It serves
 * every socket waiting on a first snapshot, joined at any point, each with its own
 * cursor, and connected phones too if a refresh asked. A socket that joined partway
 * may have missed a change made before it connected and after these reads, as an
 * event it won't be sent. That counts as a race, and the follow-up covers it.
 */
function startSnapshotBuild(): void {
  if (refreshInFlight) return;
  refreshInFlight = true;
  const broadcast = refreshWanted;
  refreshWanted = false;
  const cursor = eventReplay.getLastSeq();
  const updateStateBefore = appUpdateStateKey(getAppUpdateStatus());
  const generation = refreshGeneration;
  let raced = false;
  readSnapshotSources().then(async (sources) => {
    if (generation !== refreshGeneration) return;
    const built = assembleSnapshot(sources);
    const observationBefore = observationEpoch; // Live state above already includes changes during disk reads.
    if (hasObservationAudience()) await prepareSnapshotObservations(built);
    if (generation !== refreshGeneration) return;
    raced = observationEpoch !== observationBefore || snapshotStateChangedSince(cursor, updateStateBefore);
    if (raced) built.payload.lastSeq = cursor;
    // Built once and encoded per form, so a phone that fetches images never gets one here.
    let oversize = false;
    if (broadcast) {
      // Observation leases belong to one exact socket, including reverse virtual sockets.
      for (const client of wss?.clients ?? []) {
        const form = snapshotFormOf(client), viewer = grantViewerOf(built, client);
        const version = wsSnapshotVersions.get(client) ?? ANNEX_PROTOCOL_VERSION;
        const features = wsApprovalFeatures.get(client) ?? [];
        const frame = snapshotFrame(built, 'refresh', form, viewer, version, features, client);
        if (Buffer.byteLength(frame) > MOBILE_WS_FRAME_MAX_BYTES) oversize = true;
        else if (broadcastFrame('snapshot', frame, form, socket => socket === client) > 0) recordSnapshotFailure('send_failed');
      }
    }
    for (const ws of [...firstSnapshotWaiters]) {
      const held = heldFrames.get(ws);
      if (!held || ws.readyState !== WebSocket.OPEN) continue;
      try {
        if (!deliverFirstSnapshot(ws, held, built, 'connect')) oversize = true;
      } catch (err) {
        recordSnapshotFailure('send_failed');
        appLog('core:annex', 'error', 'Failed to send snapshot on connect', {
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    }
    if (oversize) {
      setSnapshotBlock('oversize');
      for (const ws of firstSnapshotWaiters) firstSnapshotFailed(ws);
    } else {
      clearSnapshotBlock();
    }
  }).catch((err) => {
    if (generation !== refreshGeneration) return;
    const meta = { error: err instanceof Error ? err.message : String(err) };
    if (broadcast) appLog('core:annex', 'error', 'broadcastSnapshotRefresh failed', { meta });
    if (firstSnapshotWaiters.size > 0) appLog('core:annex', 'error', 'Failed to send snapshot on connect', { meta });
    setSnapshotBlock('failed');
    for (const ws of firstSnapshotWaiters) firstSnapshotFailed(ws);
  }).finally(() => {
    // The server stopped during the build: nothing left to tell, even if it has started again.
    if (generation !== refreshGeneration) return;
    refreshInFlight = false;
    if (refreshAgain) {
      refreshAgain = false;
      broadcastSnapshotRefresh();
    } else if (raced) {
      refreshFollowUp = setTimeout(() => {
        refreshFollowUp = null;
        broadcastSnapshotRefresh();
      }, RACED_REFRESH_DELAY_MS);
      refreshFollowUp.unref?.();
    }
  });
}

/** Broadcast theme change to all connected WS clients. */
export function broadcastThemeChanged(): void {
  broadcastWs({ type: 'theme:changed', payload: { ...getThemeColors(), terminalColors: getTerminalColors() } });
}

// ---------------------------------------------------------------------------
// Server-side canvas mutation processing
// ---------------------------------------------------------------------------
//
// Reads the persisted canvas state from plugin storage, applies the mutation
// in-memory, writes the result back, and broadcasts to WS clients.  This
// runs in the main process and does not depend on the renderer's canvas
// store being loaded for the target project.

interface CanvasInstanceJSON {
  id: string;
  name: string;
  views: any[];
  viewport: { panX: number; panY: number; zoom: number };
  nextZIndex: number;
  zoomedViewId?: string | null;
  selectedViewId?: string | null;
}

/**
 * Strip `remote||satelliteId||originalId` namespace prefixes from agent/project
 * IDs in view update payloads.  Controllers send namespaced IDs but the
 * satellite must store originals so its renderer can resolve agents locally.
 */
function stripNamespacedIds(updates: Record<string, unknown>): Record<string, unknown> {
  const cleaned = { ...updates };
  for (const key of ['agentId', 'projectId'] as const) {
    if (typeof cleaned[key] === 'string') {
      const parts = (cleaned[key] as string).split('||');
      if (parts.length === 3 && parts[0] === 'remote') {
        cleaned[key] = parts[2];
      }
    }
  }
  if (cleaned.metadata && typeof cleaned.metadata === 'object') {
    const meta = { ...(cleaned.metadata as Record<string, unknown>) };
    for (const key of ['agentId', 'projectId'] as const) {
      if (typeof meta[key] === 'string') {
        const parts = (meta[key] as string).split('||');
        if (parts.length === 3 && parts[0] === 'remote') {
          meta[key] = parts[2];
        }
      }
    }
    cleaned.metadata = meta;
  }
  return cleaned;
}

async function applyCanvasMutationServerSide(
  projectId: string,
  canvasId: string,
  mutation: Record<string, unknown>,
  beforeCommit?: () => void,
): Promise<'committed' | 'not_written'> {
  const project = await findProjectById(projectId);
  if (!project) return 'not_written';

  // Read current canvas state
  const raw = await readPluginStorageKey({
    pluginId: 'canvas',
    scope: 'project-local',
    key: 'canvas-instances',
    projectPath: project.path,
  });

  let canvases: CanvasInstanceJSON[] = Array.isArray(raw) && raw.length > 0
    ? (raw as CanvasInstanceJSON[])
    : [{ id: canvasId, name: 'Canvas', views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0, zoomedViewId: null }];

  const activeIdRaw = await readPluginStorageKey({
    pluginId: 'canvas',
    scope: 'project-local',
    key: 'canvas-active-id',
    projectPath: project.path,
  });
  let activeCanvasId = (typeof activeIdRaw === 'string' && activeIdRaw) || canvases[0]?.id || canvasId;

  // Apply the mutation to the JSON data
  const type = mutation.type as string;

  switch (type) {
    case 'addCanvas': {
      const newId = `hub_${randomUUID().slice(0, 8)}`;
      canvases.push({ id: newId, name: 'Canvas', views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0, zoomedViewId: null });
      activeCanvasId = newId;
      break;
    }
    case 'removeCanvas': {
      const removeId = mutation.canvasId as string;
      if (canvases.length <= 1) break;
      canvases = canvases.filter((c) => c.id !== removeId);
      if (activeCanvasId === removeId) activeCanvasId = canvases[0].id;
      break;
    }
    case 'renameCanvas': {
      const renameId = mutation.canvasId as string;
      const name = mutation.name as string;
      const canvas = canvases.find((c) => c.id === renameId);
      if (canvas) canvas.name = name;
      break;
    }
    case 'setActiveCanvas': {
      const setId = mutation.canvasId as string;
      if (canvases.find((c) => c.id === setId)) activeCanvasId = setId;
      break;
    }
    default: {
      // View-level mutations — find the target canvas
      const canvas = canvases.find((c) => c.id === canvasId);
      if (!canvas) return 'not_written';

      switch (type) {
        case 'addView': {
          const viewId = `cv_${randomUUID().slice(0, 8)}`;
          canvas.views.push({
            id: viewId,
            type: mutation.viewType as string || 'agent',
            position: mutation.position || { x: 200, y: 200 },
            size: { width: 480, height: 480 },
            title: mutation.viewType === 'anchor' ? 'Anchor' : 'Agent',
            displayName: mutation.viewType === 'anchor' ? 'Anchor' : 'Agent',
            zIndex: canvas.nextZIndex,
            metadata: {},
          });
          canvas.nextZIndex++;
          break;
        }
        case 'addPluginView': {
          const viewId = `cv_${randomUUID().slice(0, 8)}`;
          const defaultSize = mutation.defaultSize as { width: number; height: number } | undefined;
          canvas.views.push({
            id: viewId,
            type: 'plugin',
            pluginId: mutation.pluginId,
            pluginWidgetType: mutation.qualifiedType,
            position: mutation.position || { x: 300, y: 300 },
            size: defaultSize || { width: 480, height: 480 },
            title: mutation.label as string || 'Plugin',
            displayName: mutation.label as string || 'Plugin',
            zIndex: canvas.nextZIndex,
            metadata: {},
          });
          canvas.nextZIndex++;
          break;
        }
        case 'removeView': {
          const viewId = mutation.viewId as string;
          canvas.views = canvas.views.filter((v: any) => v.id !== viewId);
          break;
        }
        case 'moveView': {
          const viewId = mutation.viewId as string;
          const pos = mutation.position as { x: number; y: number };
          const view = canvas.views.find((v: any) => v.id === viewId);
          if (view) view.position = pos;
          break;
        }
        case 'moveViews': {
          const positions = mutation.positions as Record<string, { x: number; y: number }>;
          if (positions) {
            for (const [vid, pos] of Object.entries(positions)) {
              const view = canvas.views.find((v: any) => v.id === vid);
              if (view) view.position = pos;
            }
          }
          break;
        }
        case 'resizeView': {
          const viewId = mutation.viewId as string;
          const size = mutation.size as { width: number; height: number };
          const view = canvas.views.find((v: any) => v.id === viewId);
          if (view) view.size = size;
          break;
        }
        case 'updateView': {
          const viewId = mutation.viewId as string;
          const updates = mutation.updates as Record<string, unknown>;
          const idx = canvas.views.findIndex((v: any) => v.id === viewId);
          if (idx >= 0 && updates) {
            // Strip namespace prefixes from agent/project IDs — controllers
            // send namespaced IDs (remote||satId||origId) but the satellite
            // stores original IDs so its own renderer can resolve them.
            const cleaned = stripNamespacedIds(updates);
            canvas.views[idx] = { ...canvas.views[idx], ...cleaned };
          }
          break;
        }
        case 'focusView': {
          const viewId = mutation.viewId as string;
          const view = canvas.views.find((v: any) => v.id === viewId);
          if (view) {
            view.zIndex = canvas.nextZIndex;
            canvas.nextZIndex++;
          }
          break;
        }
        case 'setViewport': {
          const vp = mutation.viewport as { panX: number; panY: number; zoom: number };
          if (vp) canvas.viewport = vp;
          break;
        }
        case 'zoomView': {
          canvas.zoomedViewId = (mutation.viewId as string) ?? null;
          break;
        }
        case 'selectView': {
          canvas.selectedViewId = (mutation.viewId as string) ?? null;
          break;
        }
      }
      break;
    }
  }

  // One commit point: access is checked inside the storage write, after its queue and preparation,
  // right before the first byte. Nothing is written for a controller that lost access meanwhile.
  // Once the canvas list is written the mutation is accepted, so the active-canvas write that
  // follows completes it rather than leaving the two keys torn.
  await writePluginStorageKey({
    pluginId: 'canvas',
    scope: 'project-local',
    key: 'canvas-instances',
    value: canvases,
    projectPath: project.path,
  }, { beforeCommit });
  await writePluginStorageKey({
    pluginId: 'canvas',
    scope: 'project-local',
    key: 'canvas-active-id',
    value: activeCanvasId,
    projectPath: project.path,
  });

  // Broadcast the updated canvas state directly to WS clients
  const targetCanvas = canvases.find((c) => c.id === canvasId) || canvases.find((c) => c.id === activeCanvasId);
  if (targetCanvas) {
    broadcastCanvasStateToClients(projectId, {
      canvasId: targetCanvas.id,
      name: targetCanvas.name,
      views: targetCanvas.views,
      viewport: targetCanvas.viewport,
      nextZIndex: targetCanvas.nextZIndex,
      zoomedViewId: targetCanvas.zoomedViewId ?? null,
      selectedViewId: targetCanvas.selectedViewId ?? null,
      allCanvasTabs: canvases.map((c) => ({ id: c.id, name: c.name })),
      activeCanvasId,
    });
  }
  return 'committed';
}

/** Broadcast canvas state update to all connected controller clients. */
export function broadcastCanvasStateToClients(projectId: string, state: unknown): void {
  broadcastWs({ type: 'canvas:state', payload: { projectId, state } });
}

/** Broadcast app-level (global scope) canvas state to all connected controller clients. */
export function broadcastAppCanvasStateToClients(state: unknown): void {
  broadcastWs({ type: 'canvas:state', payload: { projectId: null, state, scope: 'global' } });
}

/** Broadcast session pause/resume to all connected WS clients. */
export function notifySessionPause(paused: boolean): void {
  sessionPaused = paused;
  if (!paused) sessionPauseOwner = null;
  broadcastWs({ type: paused ? 'session:paused' : 'session:resumed', payload: { paused } });
}

/** Reopens pairing after it was paused for wrong PINs (Settings), with a fresh PIN. */
export function allowPairingAgain(): void {
  pairingPaused = false;
  pinFailures = 0;
  annexPeers.unlockPairing();
  if (currentPin) rotatePin('regenerated', false);
}

/** A new PIN from Settings. Paired devices stay connected: they authenticate by certificate, not PIN. */
export function regeneratePin(): void {
  rotatePin('regenerated', false);
}

/** Grace for a close frame to reach a well-behaved client before the socket is cut. */
const REVOKED_SOCKET_GRACE_MS = 250;

/** With `incarnation`: only `/ws` sockets admitted under that saved pairing, and control links are left to the caller. */
function closePeerSockets(fingerprint: string, code: number, reason: string, hard = false, incarnation?: string): void {
  // Its control connections too: a revoked peer loses both directions, and pending requests fail as revoked.
  if (incarnation === undefined) annexControl.closeFor(fingerprint, hard ? 'both' : 'in', hard);
  if (!wss) return;
  for (const client of wss.clients) {
    if (wsPeerFingerprints.get(client) !== fingerprint) continue;
    if (incarnation !== undefined && (wsPeerIncarnations.get(client) ?? '') !== incarnation) continue;
    try { client.close(code, reason); } catch (err) {
      appLog('core:annex', 'debug', 'Failed to close peer WebSocket connection', {
        meta: { fingerprint, error: err instanceof Error ? err.message : String(err) },
      });
    }
    // Revoked: cut the socket rather than wait for the other end to finish the close.
    if (hard) {
      const timer = setTimeout(() => {
        try { client.terminate(); } catch { /* telemetry-exempt: the socket is already gone */ }
      }, REVOKED_SOCKET_GRACE_MS);
      timer.unref?.();
    }
  }
}

/**
 * Disconnect a peer's WebSockets. A paired peer stays paired and may reconnect.
 * A phone's session-only pairing ends here: it lasts until a desktop disconnect
 * or Annex stops (docs/mobile-control-v1.md), so it's removed like any pairing,
 * refreshing the device list and closing with the revoked code (#3105).
 */
export function disconnectPeer(fingerprint: string): void {
  appLog('core:annex', 'info', `disconnectPeer called`, { meta: { fingerprint } });
  if (mobileSessionPeers.has(fingerprint)) {
    // Only the session ends: a lasting pairing the same phone also holds stays, as removing one never ends the other.
    if (!annexPeers.getPeer(fingerprint)) {
      revokePeer(fingerprint);
      return;
    }
    mobileSessionPeers.delete(fingerprint);
    devicesChanged();
  }
  // Cut from the desktop on purpose: its shells end rather than wait for it (#3843).
  endShellsOfPeer(fingerprint);
  closePeerSockets(fingerprint, 1000, 'disconnected_by_satellite');
  networkChannel.closeFor(fingerprint, 'in');
}

/** Close code for a peer whose pairing was removed; reconnecting gets 401 peer_not_paired. */
export const PEER_REVOKED_CLOSE_CODE = 4401;

/**
 * Remove a pairing. The entry goes first, so any reconnect (REST or WebSocket)
 * is refused with 401 peer_not_paired, then its open sockets close.
 */
export function revokePeer(fingerprint: string): boolean {
  // A network member is removed everywhere: every member hears before it's cut off (#3061).
  membership.noteLocalRemoval(fingerprint);
  // A removed phone hears it on its open connections now, before they're cut: its own fingerprint in removals (#3062).
  if (isPhoneMember(fingerprint)) tellPhoneNow(fingerprint);
  const wasSession = mobileSessionPeers.delete(fingerprint);
  if (wasSession) devicesChanged();
  const removed = annexPeers.removePeer(fingerprint) || wasSession;
  awaitingFirstConnection.delete(fingerprint);
  loggedRefusals.delete(fingerprint);
  // What it fetched whole was for this pairing: pairing again starts over (#2731).
  forgetReviewedBy(fingerprint);
  voiceDeviceEnded(fingerprint);
  endShellsOfPeer(fingerprint);
  closePeerSockets(fingerprint, PEER_REVOKED_CLOSE_CODE, 'peer_not_paired', true);
  networkChannel.closeFor(fingerprint);
  appLog('core:annex', 'info', 'Peer pairing removed', { meta: { fingerprint, removed } });
  return removed;
}

/**
 * A saved pairing ended, by any path: a removal here or by another member,
 * Forget, Retry, Reset Annex, a never-connected pairing dropped, or the same
 * computer paired again. Runs after the peer file changed. With no pairing
 * left, everything admitted under the old one is cut, as a revoke does. Paired
 * again, only connections it opened to this computer under the ended pairing
 * close: the new pairing's own connections come after and are left alone. A
 * phone's session-only pairing is its own lifetime and is not touched here.
 */
export function endConnectionsOfEndedPairing(fingerprint: string, incarnation: string): void {
  if (annexPeers.getPeer(fingerprint)) {
    // Paired again: end what was admitted under the old pairing only. The new pairing's sockets and shells stay.
    // A row that had no saved pairing gaining one ends nothing that was admitted.
    if (!incarnation) return;
    annexControl.closeFor(fingerprint, 'in', true);
    voiceDeviceEnded(fingerprint);
    endShellsOfPeer(fingerprint, incarnation);
    closePeerSockets(fingerprint, PEER_REVOKED_CLOSE_CODE, 'peer_not_paired', true, incarnation);
    return;
  }
  if (mobileSessionPeers.has(fingerprint)) return;
  awaitingFirstConnection.delete(fingerprint);
  voiceDeviceEnded(fingerprint);
  endShellsOfPeer(fingerprint);
  closePeerSockets(fingerprint, PEER_REVOKED_CLOSE_CODE, 'peer_not_paired', true);
  networkChannel.closeFor(fingerprint);
}
onPairingRetired((ended) => {
  // Only Reset Annex says every pairing ended, and it stops this server first: no connection is left to end.
  if (ended === EVERY_PAIRING) return;
  endConnectionsOfEndedPairing(ended.fingerprint, ended.incarnation);
});

/**
 * Cuts a peer's open sockets if it is no longer a paired controller here, for
 * example after this machine paired with it as a satellite, or forgot it.
 */
export function closeSocketsUnlessController(fingerprint: string): void {
  const peer = findPairedPeer(fingerprint);
  if (annexPeers.controlsThisMachine(peer) && peer!.tlsCertificateFingerprint) return;
  awaitingFirstConnection.delete(fingerprint);
  voiceDeviceEnded(fingerprint);
  endShellsOfPeer(fingerprint);
  closePeerSockets(fingerprint, PEER_REVOKED_CLOSE_CODE, 'peer_not_paired', true);
}

/** Remove every pairing and close every peer connection. */
export function revokeAllPeers(): void {
  const fingerprints = new Set([...annexPeers.listPeers().map((p) => p.fingerprint), ...mobileSessionPeers.keys(),
    ...[...(wss?.clients ?? [])].map((ws) => wsPeerFingerprints.get(ws)).filter((fp): fp is string => !!fp)]);
  mobileSessionPeers.clear();
  try { annexPeers.removeAllPeers(); }
  finally {
    awaitingFirstConnection.clear();
    loggedRefusals.clear();
    for (const fingerprint of fingerprints) {
      voiceDeviceEnded(fingerprint);
      endShellsOfPeer(fingerprint);
      closePeerSockets(fingerprint, PEER_REVOKED_CLOSE_CODE, 'peer_not_paired', true);
      networkChannel.closeFor(fingerprint);
    }
  }
}

/** Identities with an open, still-paired WebSocket to this server: the devices connected to this machine. */
export function getLiveStatusLinks(includeAddresses = false): AnnexLiveLink[] {
  return [...(wss?.clients ?? [])].flatMap((ws): AnnexLiveLink[] => {
    const status = statusConnections.get(ws);
    const peerId = wsPeerFingerprints.get(ws);
    if (!status || !peerId || reverseSockets.has(ws) || ws.readyState !== WebSocket.OPEN || wsAuthTypes.get(ws) !== 'mtls') return [];
    return [{ id: `${annexLinkId(peerId, 'events', 'in')}:${status.epoch}`, healthId: annexLinkId(peerId, 'events', 'in'), peerId, channel: 'events' as const,
      ...(includeAddresses && status.host && { endpoint: { host: status.host, port: status.port } }),
      direction: 'in' as const, connectedAt: status.connectedAt, transport: status.transport, controlReady: false, negotiatedFeatures: [], reverseSubscriptionActive: false, duplex: false }];
  });
}

export function connectedPeerFingerprints(): Set<string> {
  const connected = new Set<string>();
  for (const client of wss?.clients ?? []) {
    if (client.readyState !== WebSocket.OPEN || !socketStillPaired(client)) continue;
    const fingerprint = wsPeerFingerprints.get(client);
    if (fingerprint) connected.add(fingerprint);
  }
  return connected;
}

/** Phones paired for this session only: listed with the other devices, and gone when Annex stops. */
export function sessionOnlyPeers(): AnnexPeer[] {
  return [...mobileSessionPeers.values()];
}

/** @internal Exposed for testing only. */
export const _testing = {
  setVoiceDeviceEndedProbe: (probe?: (fingerprint: string) => void) => { voiceDeviceEndedProbe = probe; },
  handleAgentRuntimeRoute,
  handleSessionResumeRoute,
  handleManagedRemoteRoute,
  handleManagedStatusBatchRoute,
  controllerSurface,
  mobileEpoch: () => mobileCommands.epoch,
  PROJECTS_CHANGED_DEBOUNCE_MS,
  HELD_FRAMES_MAX,
  wsIconRefs,
  snapshotFrame,
  deliverFirstSnapshot,
  wsSnapshotVersions,
  wsApprovalFeatures,
  SNAPSHOT_RETRY_DELAYS_MS,
  SNAPSHOT_BUILD_TIMEOUT_MS,
  SNAPSHOT_OVERSIZE_RETRY_MS,
  SNAPSHOT_OVERSIZE_RECHECK_MS,
  ICON_RETRY_REFRESH_MAX,
  ICON_RETRY_REFRESH_DELAY_MS,
  heldBytes: (ws: WebSocket) => heldFrames.get(ws)?.bytes,
  holdForTest(ws: WebSocket, data: string) {
    const held = heldFrames.get(ws);
    if (held) holdFrame(held, data);
  },
  safeSendForTest: (ws: WebSocket, data: string) => safeSend(ws, data),
  broadcastForTest: (message: object) => broadcastWs(message),
  resetFrameLogs: () => lastFrameLimitLog.clear(),
  runMobileCommand,
  readBody,
  authenticatePeer,
  PIN_TTL_MS,
  /** Harness only: the PIN stays usable after pairing, so many clients can pair with one printed PIN. */
  setPinReusable(reusable: boolean) { pinReusable = reusable; },
  get awaitingFirstConnection() { return awaitingFirstConnection; },
  dropUnconnectedPeers,
  SERVER_HEARTBEAT_INTERVAL_MS,
  wsLiveness,
  wsAuthTypes,
  wsPeerFingerprints,
  wsPeerPins,
  /** Tags a test socket as accepted for `fingerprint` with certificate `pin`, as an upgrade would. */
  registerPeerSocket(ws: WebSocket, fingerprint: string, pin: string, features: readonly string[] = []) {
    wsApprovalFeatures.set(ws, features);
    wsAuthTypes.set(ws, 'mtls');
    wsPeerFingerprints.set(ws, fingerprint);
    wsPeerPins.set(ws, pin);
    wsPeerIncarnations.set(ws, pairingIncarnationNow(fingerprint));
  },
  socketStillPaired,
  subscribeReverse,
  shellOwners,
  detachedShells,
  shellTombstones,
  addShellTombstone,
  endUnauthorizedDetachedShells,
  sameDevice,
  MAX_SHELL_TOMBSTONES_PER_DEVICE,
  SHELL_REATTACH_GRACE_MS,
  get wss() { return wss; },
  get heartbeatRunning() { return heartbeatSweep.isRunning(); },
  get trackedQuickAgents() { return trackedQuickAgents; },
  quickAgentCleanupTimers,
  releaseMtlsLockIfLastClient,
  get sessionPauseOwner() { return sessionPauseOwner; },
  setSessionPauseOwner(fp: string | null) { sessionPauseOwner = fp; },
  resetSessionPauseOwner() { sessionPauseOwner = null; sessionPaused = false; },
  detailedStatusCache,
  getDetailedStatus,
  pushChatStatus,
  captureAgentObservation,
  pushAgentObservation,
  prepareSnapshotObservations,
  lastChatStatusPush,
  buildSnapshot: async () => assembleSnapshot(await readSnapshotSources()).payload,
  findAgentAcrossProjects,
  clearAgentLookupCache,
  boundedErrorMeta,
  handleSpawnQuickAgentWs,
  agentLastActivity,
  noteAgentActivity,
};

async function handleGroupProjectShoulderTapRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const gpId = decodeURIComponent(match[1]);
  const project = await groupProjectRegistry.get(gpId);
  if (!project) {
    sendJson(ctx.res, 404, { error: 'group_project_not_found' });
    return;
  }
  readJsonBody(ctx, async (body) => {
    const sender = (body.sender as string) || 'remote';
    const targetAgentId = (body.targetAgentId as string) || null;
    const message = body.message as string;
    if (!message) {
      sendJson(ctx.res, 400, { error: 'message is required' });
      return;
    }
    try {
      // Deprecated route retained for older phones and supported plugin APIs.
      // Direct messages are durable inbox posts; announcements live in general.
      // Same person author as bulletin posts; OTHER_DESKTOP also rejects agent-driven plugin calls.
      const posted = await postLegacyGroupMessage(groupProjectHost, project, sender, targetAgentId, message, { label: 'user' });
      if (!posted) {
        sendJson(ctx.res, 404, { error: 'group_project_member_not_found' });
        return;
      }
      if (!posted.pending) annexEventBus.emitBulletinMessage(gpId, posted);
      const result = { taskId: posted.id, delivered: [] as string[], failed: [] as string[], message: posted, deprecated: true };
      sendJson(ctx.res, 200, result);
    } catch (err) {
      sendJson(ctx.res, 500, { error: err instanceof Error ? err.message : 'shoulder_tap_failed' });
    }
  });
}

async function handleGroupProjectPollingRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const gpId = decodeURIComponent(match[1]);
  readJsonBody(ctx, async (body) => {
    const enabled = body.enabled;
    if (typeof enabled !== 'boolean') {
      sendJson(ctx.res, 400, { error: 'enabled (boolean) is required' });
      return;
    }
    try {
      // Deprecated compatibility route: no caller can restart a polling loop.
      const project = await groupProjectHost.get(gpId);
      const result = project ? { pollingEnabled: false, mode: 'notices', members: await groupProjectHost.resolveMembers(gpId), deprecated: true } : null;
      if (!result) {
        sendJson(ctx.res, 404, { error: 'group_project_not_found' });
        return;
      }
      sendJson(ctx.res, 200, result);
    } catch (err) {
      sendJson(ctx.res, 500, { error: err instanceof Error ? err.message : 'set_polling_failed' });
    }
  });
}
