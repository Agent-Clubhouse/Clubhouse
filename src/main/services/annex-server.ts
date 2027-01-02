import { sendJson } from './annex-http';
import { combinePrivateReadAssertions } from './annex-private-read';
import { TELEMETRY_PARITY_SAVE_AZURE_MAX_BYTES, TELEMETRY_PARITY_SAVE_OTLP_MAX_BYTES } from '../../shared/remote-telemetry-parity';
import { CONNECTIONS_PARITY_LIMITS } from '../../shared/remote-connections-parity';
import { DISPATCHER_PARITY_LIMITS } from '../../shared/remote-dispatcher-parity';
import { onProviderRecoveryChanged } from './provider-recovery';
import { flushPeerObservations } from './annex-peer-store';
import { approvalFeatures } from '../../shared/approval-features';
import { SNAPSHOT_VERSIONS, negotiateSnapshotVersion, snapshotVersionsFromQuery, type SnapshotVersions } from '../../shared/annex-snapshot-protocol';
import { serializeAnnexClientHeader } from '../../shared/annex-client-info';
import { localAnnexClientInfo } from './annex-client-info';
import { annexTransport, observeInboundEventSocket } from './annex-link-status';
import { AgentWorkClosedError } from './launch-gate';
import { classifyConnectionError } from '../../shared/annex-problems';
import { isSupportedRemotePtySize } from '../../shared/terminal-geometry';
import { onAgentDisplayState } from './agent-display-state';
import * as http from 'http';
import * as https from 'https';
import * as tls from 'tls';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomBytes, randomUUID } from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import * as annexTls from './annex-tls';
import { onProjectStateChange } from './project-state-store';
import { onFinishedQuickAgentsChange } from './finished-quick-agents-store';
import type { CanvasMutation } from '../../shared/types';
import { isValidCanvasMutation } from '../../shared/canvas-mutation-validation';
import { isRecord } from '../../shared/records';
import { mobileExecutionPolicies } from './mobile-execution-policy';
import { phoneChatEvent } from './mobile-dispatcher';
import { clearMobileSettingsCaches } from './mobile-settings-cache';
import { sniffImage } from './agent-runtime/chat-attachments';

import * as networkChannel from './annex-network-channel';
import * as annexControl from './annex-control';
import { ControlRevokedError } from './annex-control-revoked';
import { CLIPBOARD_IMAGE_MAX_BASE64 } from '../../shared/annex-binary-limits';
import { decodeControlBody, type ControlHttpRequest } from '../../shared/annex-control-protocol';
import * as membership from './annex-network-membership';
import * as agentCalls from './annex-agent-calls';
import { receiveCapacityProbe } from './handoff-capacity-host';
import { receiveQuotaForecastProbe } from './quota-forecast-host';
import * as annexEventBus from './annex-event-bus';
import * as annexSettings from './annex-settings';
import { annexNetworkProfile } from './annex-network-profile';
import { listenPreferringPort, type ListenFn } from './annex-listen';
import * as annexIdentity from './annex-identity';
import * as annexPeers from './annex-peers';
import { authorize, authorizeControlLink, isRefusal, reauthorize, refuse, stillAuthorized, type AnnexPrincipal } from './annex-authorizer';
import { devicesChanged, onDevicePresenceChanged } from './annex-device-signal';
import { annexStatusChanged } from './annex-status-signal';
import * as agentConfig from './agent-config';
import * as ptyManager from './pty-manager';
import * as eventReplay from './annex-event-replay';
import { registerControllerShells } from './pty-shell-sessions';
import { MAX_SHELL_TOMBSTONES_PER_DEVICE, SHELL_REATTACH_GRACE_MS, sameDevice } from './annex-controller-shells';
import { isChatAgent } from './agent-runtime';
import { AgentStoppingError } from './agent-runtime/agent-stopping';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import { every, socketLiveness } from './timing';
import { configureAnnexChatTailProjection } from './annex-chat-tail';
import { resetControllerChatReads } from './annex-controller-chat';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { IPC } from '../../shared/ipc-channels';
import { observeQuickAgents } from './quick-agent-service';
import { observeQuickAgentRuntimes } from './quick-agent-events';
import { handshakeAttributes, parseTelemetryHello, telemetryHelloAck } from '../telemetry/annex-handshake';
import { rememberAnnexIncidentPhone, rememberAnnexIncidentTrace } from '../telemetry/feedback-incident';
import { tel, withRemoteParent } from '../telemetry/facade';
import { annexCommandFlow } from '../telemetry/annex-telemetry';
import { traceHttpResponse } from '../telemetry/annex-request';
import { validatedTraceparent } from '../telemetry/trace-context';
import {
  annexRestFlow, recordClients, recordControlDenied, recordReplay, recordServerStarted, recordTlsFallback, restTraceparent, setAnnexRoutes,
  wsTraceparent,
} from '../telemetry/annex-telemetry';
import { VOICE_ROUTES, type VoiceRouteKind } from './annex-voice-routes';
import { EVERY_PAIRING, onPairingRetired } from './pairing-bindings';
import { GROUP_PARITY_INJECT_BODY_MAX_BYTES, GROUP_PARITY_MEMBERSHIP_BODY_MAX_BYTES } from '../../shared/remote-group-parity';
import { isEntityPatch } from './annex-progressive-snapshot';
import { WS_DEFLATE_OPTIONS, refuseUpgrade } from './annex-wire';
import { ANNEX_STREAM_SCOPE_FEATURE } from '../../shared/annex-stream-scope';
import { type AnnexHttpRoute, type AnnexRouteContext, boundedErrorMeta, failRouteRequest, privateRequestRefused, readBody } from './annex-route';
import { agentCallRoutePattern, CONNECTION_DIRECTIONS_ROUTE, FEDERATION_CONTROLLER_ROUTE, LINKED_PROJECT_STATE_ROUTE, PROJECT_LINKS_ROUTE } from './annex-network-routes';
import { PEER_REVOKED_CLOSE_CODE, reverseIncomingMessage, ReverseResponse, ReverseSubscriber } from './annex-reverse-io';
import { resetFrameLogs } from './annex-frame-limits';
import {
  authorizerDeps, clientKindOf, controlFence, controllerSurface, controlStillAllowed, findPairedPeer, humanPairings, mobileCommands,
  mobileSessionPeers, nextServerGeneration, pairingIncarnationNow, privateStreamScopes, reverseSockets, serverGeneration, setTlsServer,
  setWebSocketServer, socketStillPaired, statusConnections, streamScopeRequested, tlsServer, type WsAuthType, wsAuthTypes, wsClientKinds,
  wsPeerFingerprints, wsPeerIncarnations, wsPeerPins, wss, wsTelemetryPeerServices,
} from './annex-sockets';
import { agentLastActivity, detailedStatusCache, getDetailedStatus, noteAgentActivity } from './annex-agent-status';
import {
  cancelQuickAgentCleanup, localQuickRuns, quickAgentCleanupTimers, quickAgentWireFields, setTrackedQuickAgent, trackedQuickAgents, untrackQuickAgent,
} from './annex-quick-agents';
import {
  broadcastAndBuffer, broadcastWs, firstSnapshotWaiters, handOffEntityPatch, HELD_FRAMES_MAX, heldFrames, holdFirstFrames, holdFrame,
  issuePrivateStreamScope, parkedSockets, patchedAgents, safeSend, withdrawnAgents, wsIconRefs, wsProgressive,
} from './annex-live-frames';
import {
  backgroundLeases, endBackgroundLease, endUnauthorizedBackgroundLeases, lockingSockets, owesTier2, parkMobileSocket, reattachBackgroundLease,
  releaseMtlsLockIfLastClient, releaseSocketLock, sessionPauseOwner, tier2Receipts, tier2Waiters, wsLiveness, setSessionPaused, setSessionPauseOwner,
} from './annex-parked-sockets';
import { captureAgentObservation } from './annex-agent-observation';
import {
  broadcastSnapshotRefresh, deliverFirstSnapshot, ICON_RETRY_REFRESH_DELAY_MS, ICON_RETRY_REFRESH_MAX, noteProjectChange, noteSnapshotChange,
  prepareSnapshotObservations, prunePatchedAgents, pushAgentObservation, readSnapshotSources, refreshDebounce, refreshHasReader, refreshSnapshotNow,
  scheduleSnapshotRefresh, sendFirstSnapshot, SNAPSHOT_BUILD_TIMEOUT_MS, SNAPSHOT_OVERSIZE_RECHECK_MS, SNAPSHOT_OVERSIZE_RETRY_MS,
  SNAPSHOT_REFRESH_DEBOUNCE_MS, SNAPSHOT_RETRY_DELAYS_MS, wsApprovalFeatures, wsSnapshotVersions, stopSnapshots,
} from './annex-snapshot';
import { assembleSnapshot, snapshotFrame } from './annex-snapshot-assemble';
import {
  authenticatePeer, awaitingFirstConnection, callerOf, directCaller, loggedRefusals, logRefusedPeer, type PeerAuthResult, reauthorizeDirect,
  rememberAuthenticatedClient, rememberClientHeader, serverClientHeader,
} from './annex-peer-auth';
import { clearAgentLookupCache, findAgentAcrossProjects, findProjectById } from './annex-agent-lookup';
import {
  closePtyInputPacer, handleAgentBufferRoute, handleAttachWs, handleCloseShellWs, handleShellBusyRoute, handleSpawnShellWs, MAX_PTY_INPUT_SIZE,
  ptyInputPacerFor, sendPtyError, sendWsError, shells, withLifecycleSlot,
} from './annex-terminals';
import { handleKillAgentWs, handleSpawnQuickAgentWs, handleWakeAgentWs } from './annex-agent-start-stop';
import { endAllVoiceCalls, voiceHeartbeat, voiceRouteHandler, setVoiceDeviceEndedProbe } from './annex-voice-calls';
import {
  advertise, advertisedHosts, boundHost, pairingPort, republishLater, serverPort, unpublishBonjour, setBoundHost, setServerPort, setPairingPort,
  setRepublishBonjour,
} from './annex-advertise';
import { pushNetworkToPhones, forgetNetworkTold } from './annex-phone-network-push';
import { endConnectionsOfEndedPairing } from './annex-cut-off';
import {
  answeredPreflight, dropUnconnectedPeers, getStatus, handlePairingRequest, handleTlsPair, listenerPortsMoved, pairedDeviceAlias, pairingServer,
  PIN_TTL_MS, prunePins, rotatePin, sendIdentity, setPairingServer, setListenerPortsMoved, stopPairing, setPinReusable,
} from './annex-pairing-server';
import {
  handleGitListWorktreesRoute, handleGitOperationRoute, handleGitReadRoute, handleGroupProjectNetworkRoute, handleHeldMessageRoute,
  handleMobileArtifactContentRoute, handleMobileArtifactInboxRoute, handleMobileContentRoute, handleMobileFullEventRoute,
  handleMobileImportLocalImageRoute, handleMobileLinkRoute, handleMobileRetryHandshakeRoute, handleMobileStatRoute, handleNetworkAgentCallRoute,
  handleNetworkAgentDeliveryCapabilitiesRoute, handleNetworkAgentReceiptRoute, handleNetworkArtifactRoute, handleNetworkConnectionsRoute,
  handleNetworkHandoffsRoute, handleNetworkHandoffTransferRoute, handleOperationCapabilitiesRoute, handleOperationReceiptRoute,
  handleReplicaNetworkRoute, handleRunTranscriptRoute, handleSentFileRoute, handleSessionListRoute, handleSessionResumeRoute,
  handleSessionSummaryRoute, handleSessionTranscriptRoute, hostOperationRoute, hostOperationRows, managedMcpStageRoute, managedSkillStageRoute,
  mobileAttachments, mobileStarts, networkProbeRoute, operationReceipts, uploadRoutes,
} from './annex-route-sets';
import {
  handleManagedRemoteRoute, handleManagedStatusBatchRoute, handleMobileAgentSettingsRoute, handleMobileCommandReceiptRoute, handleMobileCommandRoute,
  handleMobileCreateOptionsRoute, handleMobileDispatcherSettingsRoute, handleMobileHelperRoutingRoute, handleProjectManagementRoute,
  handleUpdateRecoveryRoute, runMobileCommand,
} from './annex-phone-command-routes';
import {
  captureRecoveryPublication, handleMobileNetworkMembersRoute, handleMobileNetworkRoute, handleMobilePairingDeleteRoute,
  handleMobilePairingReviewRoute, handlePairingRecoveryRoute,
} from './annex-phone-pairing-routes';
import { handleMobileHandoffsRoute, handleMobileHandoffTargetsRoute } from './annex-phone-handoff-routes';
import {
  handleAgentRuntimeRoute, handleDurableCreationRoute, handleDurableDeleteRoute, handleFullQueuedPermissionRoute, handlePermissionResponseRoute,
  handleProjectAgentsRoute, handleProjectsRoute, handleStatusRoute, handleWorktreeStatusRoute,
} from './annex-agent-routes';
import {
  handleAgentArtifactsRoute, handleFileWatchRoute, handleIconRoute, handleProjectFileOperationRoute, handleProjectFilesReadRoute,
  handleProjectFilesTreeRoute, handleTerminalFileDropRoute, reclaimTerminalDropStorage, stopFileWatches,
} from './annex-file-routes';
import {
  appSettingsShutdownGraceSockets, handleAnnexStatusRoute, handleAppSettingsRoute, handleHandoffPolicyRoute, handleHostAvailabilityRoute,
  handleHumanActionsRoute, handleHumanHelperSettingsRoute, handleMarketplaceRoute, handleRelationshipsRoute, handleStartupStatusRoute,
  incomingSockets,
} from './annex-app-routes';
import {
  handleGroupProjectBulletinProtectionRoute, handleGroupProjectDeleteRoute, handleGroupProjectDigestRoute, handleGroupProjectGetRoute,
  handleGroupProjectInjectRoute, handleGroupProjectMessagesRoute, handleGroupProjectPatchRoute, handleGroupProjectPollingRoute,
  handleGroupProjectPostMessageRoute, handleGroupProjectRolesRoute, handleGroupProjectShoulderTapRoute,
} from './annex-group-project-routes';
import {
  agentConfigRoutes, agentParityReadRoute, agentParityWriteRoute, agentReadsParityRoute, annexSettingsReadRoute, annexSettingsWriteRoute,
  appParityReadRoute, appParityWriteRoute, connectionsParityPreviewRoute, connectionsParityReadRoute, connectionsParityWriteRoute,
  dispatcherParityReadRoute, dispatcherParityWriteRoute, groupParityPreviewRoute, groupParityReadRoute, groupParityWriteRoute,
  handleAgentActionsCatalogRoute, handleAgentAppDefaultsRoute, handleAgentProjectCatalogRoute, handleAgentSettingsDetailsRoute,
  handleDispatcherAgentCardGetRoute, handleDispatcherAgentCardSaveRoute, handleDispatcherReadRoute, handleGroupProjectOwnGrantRoute,
  handleManagedLibraryRoute, handleNotificationSettingsRoute, handleOtherAppPreferencesRoute, handleSelectedDispatcherDetailsRoute, NO_QUERY,
  projectParityReadRoute, projectParityWriteRoute, telemetryParityReadRoute, telemetryParityWriteRoute,
} from './annex-details-routes';
import {
  cannotBeReplayed, configureMobileResume, foregroundMobileSocket, handleMobileCapabilitiesRoute, replayToMobile, resumeMobileSocket, wsResumeOffers,
} from './annex-phone-sync';
import {
  handleControllerChatRoute, handleMobileAgentStateRoute, handleMobileCanvasRoute, handleMobileChatRoute, handleMobileChatSessionsRoute,
} from './annex-phone-chat-routes';
import {
  applyCanvasMutationServerSide, forwardAppEvents, lastChatStatusPush, PROJECTS_CHANGED_DEBOUNCE_MS, pushChatStatus, unsubscribeEventBus,
} from './annex-app-events';

export { reclaimTerminalDropStorage } from './annex-file-routes';
export { broadcastAppCanvasStateToClients, broadcastCanvasStateToClients, broadcastThemeChanged, notifySessionPause } from './annex-app-events';

export { republishAdvertisement } from './annex-advertise';
export { closeSocketsUnlessController, disconnectPeer, endConnectionsOfEndedPairing, revokePeer } from './annex-cut-off';
export { allowPairingAgain, getStatus, pairedDeviceAlias, regeneratePin } from './annex-pairing-server';

export { broadcastSnapshotRefresh } from './annex-snapshot';
export type { AgentChange } from './annex-snapshot';

export { connectedPeerFingerprints, getLiveStatusLinks, sessionOnlyPeers } from './annex-sockets';
export { getAgentExecutionMode } from './annex-agent-status';
/** Answers 503 to everything when the TLS server couldn't be created. Nothing authenticated is ever served without TLS. */
let httpServer: http.Server | null = null;
const APP_SETTINGS_SHUTDOWN_GRACE_MS = 2_000;

// Existing lifecycle observations, forwarded on the existing status transport. No starts or writes.
configureAnnexChatTailProjection(phoneChatEvent);
onProviderRecoveryChanged(() => { if (wss) broadcastSnapshotRefresh(); });
onAgentDisplayState((agentId, status) => {
  if (wss) { broadcastAndBuffer('agent:status', { agentId, status }); pushAgentObservation(agentId); }
});
/** Stops pushing network changes to phones. */
let unsubMembership: (() => void) | null = null;
const pendingListens = new Set<() => void>();
let nextStatusConnection = 0;
// Local terminal input refuses a controller's shell, attached, claimed or waiting for its device; a local
// terminal that replaces one ends the controller's claim as the shell's exit would.
registerControllerShells({ has: (id) => shells.has(id), end: (id, exitCode) => { shells.exited(id, exitCode); } });
onDevicePresenceChanged(() => {
  humanPairings.observe(); privateStreamScopes.revalidate();
  for (const ws of wss?.clients ?? []) issuePrivateStreamScope(ws);
});
let staleEvictionInterval: ReturnType<typeof setInterval> | null = null;

// Server-side WebSocket heartbeat: detect dead controller connections (e.g. mobile app killed)
const SERVER_HEARTBEAT_INTERVAL_MS = 30_000; // 30s ping interval
const heartbeatSweep = every(() => {
  if (!wss) return;
  endUnauthorizedBackgroundLeases();
  try { shells.endUnauthorized(); } catch (err) {
    appLog('core:annex', 'error', 'Ending unauthorized detached shells failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
    tel.exception(Object.assign(new Error('annex_detached_shell_sweep_failed'), { stack: undefined }), { origin: 'main', handled: true });
  }
}, SERVER_HEARTBEAT_INTERVAL_MS, { unref: false });

// ---------------------------------------------------------------------------
// Clipboard image forwarding
// ---------------------------------------------------------------------------

export { CLIPBOARD_IMAGE_MAX_BASE64 } from '../../shared/annex-binary-limits';
export { PEER_REVOKED_CLOSE_CODE };
export { MOBILE_RICH_READS_GLOBAL } from './annex-chat-content-routes';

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
        // telemetry-exempt: logged at warn on unexpected failure; ENOENT means the file was already removed.
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          logFailure('core:annex', 'Clipboard image cleanup failed', err, {}, 'warn');
        }
      }
    }, CLIPBOARD_IMAGE_CLEANUP_MS);

    appLog('core:annex-server', 'info', 'clipboard:image — wrote temp file', {
      meta: { agentId, filePath, size: buffer.length },
    });

    // Inject the file path into the agent's PTY input using bracketed paste
    // so the terminal treats it as pasted content (same as Cmd+V text paste).
    ptyManager.write(agentId, `\x1b[200~${filePath}\x1b[201~`);
  } catch (err) {
    // telemetry-exempt: logged as an error; the sender gets a fixed code, never the error text.
    logFailure('core:annex-server', 'clipboard:image — failed to write temp file', err, { agentId }, 'error');
    // The sender gets a fixed code (#5602), never the error text or anything of the image.
    const code = err instanceof AgentWorkClosedError ? err.code : 'internal_error';
    return { code, message: code, op: 'clipboard:image', agentId };
  }
}

observeQuickAgentRuntimes(() => {
  noteSnapshotChange();
});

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

// Pins, marks or activity changed on the desktop or from a phone: tell connected phones.
onProjectStateChange(() => {
  if (!wss) return;
  noteProjectChange(false);
  if (refreshHasReader()) scheduleSnapshotRefresh();
});

// A quick agent finished, or one was dismissed, on the desktop or from a phone: tell connected phones.
onFinishedQuickAgentsChange(() => {
  noteSnapshotChange();
});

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

async function dispatchRoute(ctx: AnnexRouteContext, route: AnnexHttpRoute, match: RegExpMatchArray): Promise<void> {
  try {
    await route.handler(ctx, match);
  } catch (error) {
    // telemetry-exempt: failRouteRequest answers the request with a closed failure.
    failRouteRequest(ctx, error);
  }
}

function mobileArtifactHeaders(res: http.ServerResponse): void {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

/** Capture the original pairing before even the cold import can yield. */
function mobileArtifactRoute(action: import('./annex-mobile-artifact-routes').MobileArtifactAction): AnnexHttpRoute['handler'] {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray) => {
    mobileArtifactHeaders(ctx.res);
    if (privateRequestRefused(ctx)) return;
    const caller = callerOf(ctx, () => !ctx.signal?.aborted);
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, caller.whileWaiting(() => new Error('agent-artifact:denied')));
    ctx.assertRecoveryCurrent = current;
    try { current(); } catch {
      // telemetry-exempt: a retired request has no private answer.
      ctx.req.resume(); sendJson(ctx.res, 403, { error: 'agent-artifact:denied' }); return;
    }
    const { handleMobileAgentArtifact } = await import('./annex-mobile-artifact-routes');
    await handleMobileAgentArtifact(ctx, match, action, caller, current);
  }, { privateRead: true as const });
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
  { method: 'GET', pattern: /^\/api\/v1\/app\/availability$/, handler: handleHostAvailabilityRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/app\/availability$/, handler: handleHostAvailabilityRoute },
  { method: 'GET', pattern: /^\/api\/v1\/relationships\/capabilities$/, handler: (ctx, match) => handleRelationshipsRoute(ctx, 'capabilities', match) },
  { method: 'GET', pattern: /^\/api\/v1\/relationships\/view(\?.*)?$/, handler: (ctx, match) => handleRelationshipsRoute(ctx, 'view', match) },
  { method: 'POST', pattern: /^\/api\/v1\/relationships\/admission$/, handler: (ctx, match) => handleRelationshipsRoute(ctx, 'admit', match) },
  { method: 'POST', pattern: /^\/api\/v1\/relationships\/operations$/, handler: (ctx, match) => handleRelationshipsRoute(ctx, 'submit', match) },
  { method: 'GET', pattern: /^\/api\/v1\/relationships\/operations\/([^/?#]+)(\?.*)?$/, handler: (ctx, match) => handleRelationshipsRoute(ctx, 'status', match) },
  { method: 'GET', pattern: /^\/api\/v1\/app\/startup$/, handler: handleStartupStatusRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?#]+)\/handoff-policy$/, handler: (ctx, match) => handleHandoffPolicyRoute(ctx, 'read', match) },
  { method: 'POST', pattern: /^\/api\/v1\/project-handoff-policy\/operations$/, handler: (ctx, match) => handleHandoffPolicyRoute(ctx, 'submit', match) },
  { method: 'GET', pattern: /^\/api\/v1\/project-handoff-policy\/operations\/([^/?#]+)\/([^/?#]+)$/, handler: (ctx, match) => handleHandoffPolicyRoute(ctx, 'status', match) },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/agents\/([^/]+)\/attachments$/, handler: uploadRoutes.image },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/agents\/([^/?]+)\/file-attachments(\?.*)?$/, handler: uploadRoutes.file },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/?]+)\/attachments\/([^/?]+)(\?.*)?$/, handler: handleSentFileRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/]+)\/stat(\?.*)?$/, handler: handleMobileStatRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/?]+)\/run-transcript(\?.*)?$/, handler: handleRunTranscriptRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/]+)\/content(\?.*)?$/, handler: handleMobileContentRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agent-artifacts(\?.*)?$/, handler: mobileArtifactRoute('list') },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agent-artifacts\/mention-targets(\?.*)?$/, handler: mobileArtifactRoute('mention-targets') },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agent-artifacts\/([^/?#]+)\/versions\/([^/?#]+)\/manifest(\?.*)?$/, handler: mobileArtifactRoute('manifest') },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agent-artifacts\/([^/?#]+)\/versions\/([^/?#]+)\/files\/([^?]+)(\?.*)?$/, handler: mobileArtifactRoute('asset') },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/agent-artifacts\/([^/?#]+)\/data(\?.*)?$/, handler: mobileArtifactRoute('data') },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agent-artifacts\/([^/?#]+)\/comments(\?.*)?$/, handler: mobileArtifactRoute('comments-list') },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/agent-artifacts\/([^/?#]+)\/comments(\?.*)?$/, handler: mobileArtifactRoute('comments-create') },
  { method: 'POST', pattern: /^\/api\/v1\/mobile\/agent-artifacts\/([^/?#]+)\/comments\/([^/?#]+)\/replies(\?.*)?$/, handler: mobileArtifactRoute('comments-reply') },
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
  { method: 'GET', pattern: /^\/api\/v1\/app\/notification-settings$/, handler: handleNotificationSettingsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/managed-library(?:\?[^#]*)?$/, handler: handleManagedLibraryRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/agent-defaults$/, handler: handleAgentAppDefaultsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/app\/other-preferences$/, handler: handleOtherAppPreferencesRoute },
  { method: 'GET', pattern: /^\/api\/v1\/network\/agent-actions-catalog(?:\?.*)?$/, handler: handleAgentActionsCatalogRoute },
  { method: 'GET', pattern: /^\/api\/v1\/network\/dispatcher-read(?:\?.*)?$/, handler: handleDispatcherReadRoute },
  { method: 'POST', pattern: /^\/api\/v1\/network\/project-links-capabilities$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, PROJECT_LINKS_ROUTE, true) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/project-links$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, PROJECT_LINKS_ROUTE, false) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/linked-project-state-capabilities$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, LINKED_PROJECT_STATE_ROUTE, true) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/linked-project-state$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, LINKED_PROJECT_STATE_ROUTE, false) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/federation-controller-capabilities$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, FEDERATION_CONTROLLER_ROUTE, true) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/federation-controller$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, FEDERATION_CONTROLLER_ROUTE, false) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/connection-directions-capabilities$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, CONNECTION_DIRECTIONS_ROUTE, true) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/connection-directions$/, handler: (ctx) => handleReplicaNetworkRoute(ctx, CONNECTION_DIRECTIONS_ROUTE, false) },
  { method: 'POST', pattern: /^\/api\/v1\/network\/handoff-capacity$/, handler: networkProbeRoute((machine, body) => receiveCapacityProbe(machine, body), 'capacity_unavailable') },
  { method: 'POST', pattern: /^\/api\/v1\/network\/quota-forecast$/, handler: networkProbeRoute((machine, body) => receiveQuotaForecastProbe(machine, body), 'quota_forecast_unavailable') },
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
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/agents\/([^/]+)\/settings(\?.*)?$/, handler: handleMobileAgentSettingsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/helper-routing(\?.*)?$/, handler: handleMobileHelperRoutingRoute },
  { method: 'GET', pattern: /^\/api\/v1\/mobile\/dispatcher\/settings$/, handler: handleMobileDispatcherSettingsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/actions\/catalog$/, handler: handleHumanActionsRoute },
  ...hostOperationRows('agent-helper-template', ['/api/v1/projects/{project}/agents/{agent}/helper-template']),
  ...hostOperationRows('agent-icon', ['/api/v1/projects/{project}/agents/{agent}/icon']),
  ...hostOperationRows('checkpoint', ['/api/v1/projects/{project}/agents/{agent}/checkpoints']),
  ...hostOperationRows('folder-settings', ['/api/v1/folder-settings']),
  ...hostOperationRows('agent-instructions', ['/api/v1/projects/{project}/agents/{agent}/instructions'], { privateRead: true }),
  ...hostOperationRows('managed-parts', ['/api/v1/projects/{project}/agents/{agent}/managed-blocks/new', '/api/v1/projects/{project}/agents/{agent}/managed-blocks/parts/{part}'], { privateRead: true }),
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
  ...hostOperationRows('managed-templates', ['/api/v1/app/managed-templates/new', '/api/v1/app/managed-templates/templates/{template}'], { privateRead: true }),
  ...hostOperationRows('managed-setup', ['/api/v1/projects/{project}/agents/{agent}/managed-setup'], { privateRead: true }),
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/skills$/, handler: hostOperationRoute('agent-provider-skills', 'view', { privateRead: true }) },
  ...hostOperationRows('agent-provider-skills', ['/api/v1/projects/{project}/agents/{agent}/skills/{skill}'], { privateRead: true }),
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/launch-catalog$/, handler: hostOperationRoute('agent-launch-catalog', 'view', { privateRead: true }) },
  ...hostOperationRows('agent-provider-mcp', ['/api/v1/projects/{project}/agents/{agent}/mcp-config'], { privateRead: true }),
  ...hostOperationRows('agent-permissions', ['/api/v1/projects/{project}/agents/{agent}/permission-rules'], { privateRead: true }),
  ...hostOperationRows('group-board', ['/api/v1/group-projects/{group}/board-retention'], { privateRead: true }),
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
  { method: 'GET', pattern: /^\/api\/v1\/identity$/, handler: async ctx => sendIdentity(ctx.res) },
  { method: 'GET', pattern: /^\/api\/v1\/annex\/status(\?.*)?$/, handler: handleAnnexStatusRoute },
  { method: 'GET', pattern: /^\/api\/v1\/annex\/settings$/, handler: annexSettingsReadRoute((host, authorized) => host.readAnnexSettings(authorized), 'annex_settings_read_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/annex\/network-members$/, handler: annexSettingsReadRoute((host, authorized) => host.listNetworkMembers(authorized), 'annex_network_members_read_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/annex\/devices\/rename$/, handler: annexSettingsWriteRoute((host, body, authorized) => host.renameDevice(body, authorized), 'annex_device_rename_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/status$/, handler: handleStatusRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects$/, handler: handleProjectsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/agents$/, handler: handleProjectAgentsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/]+)\/runtime$/, handler: handleAgentRuntimeRoute },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/([^/]+)\/runtime$/, handler: handleAgentRuntimeRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/]+)\/buffer$/, handler: handleAgentBufferRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/]+)\/shell-busy$/, handler: handleShellBusyRoute },
  { method: 'GET', pattern: /^\/api\/v1\/dispatcher\/details(\?.*)?$/, handler: handleSelectedDispatcherDetailsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/dispatcher\/connectable-agents(?:\?.*)?$/, handler: dispatcherParityReadRoute((host, authorized) => host.listConnectableAgentsForRemote(authorized), 'dispatcher_connectable_agents_failed', NO_QUERY) },
  { method: 'GET', pattern: /^\/api\/v1\/dispatcher\/agent-cards\/([^/?]+)(?:\?.*)?$/, handler: handleDispatcherAgentCardGetRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/dispatcher\/agent-cards\/([^/?]+)$/, handler: handleDispatcherAgentCardSaveRoute },
  { method: 'GET', pattern: /^\/api\/v1\/dispatcher\/teaching(?:\?.*)?$/, handler: dispatcherParityReadRoute((host, authorized) => host.readTeachingForRemote(authorized), 'dispatcher_teaching_failed', NO_QUERY) },
  { method: 'GET', pattern: /^\/api\/v1\/dispatcher\/setup\/check-behavior(?:\?.*)?$/, handler: dispatcherParityReadRoute((host, authorized, _match, query) => host.checkBehaviorForRemote(query.get('provider'), query.get('level'), authorized), 'dispatcher_check_behavior_failed', { required: ['provider', 'level'] }) },
  { method: 'POST', pattern: /^\/api\/v1\/dispatcher\/setup\/status$/, handler: dispatcherParityWriteRoute((host, body, authorized) => host.setSetupStatusForRemote(body, authorized), 'dispatcher_setup_status_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/dispatcher\/setup\/complete$/, handler: dispatcherParityWriteRoute((host, body, authorized) => host.completeSetupForRemote(body, authorized), 'dispatcher_complete_setup_failed', DISPATCHER_PARITY_LIMITS.maxSetupBodyBytes) },
  { method: 'POST', pattern: /^\/api\/v1\/dispatcher\/setup\/try-personality$/, handler: dispatcherParityWriteRoute((host, body, authorized, _match, ctx) => host.tryPersonalityForRemote(body, ctx.principal.fingerprint, authorized), 'dispatcher_try_personality_failed', DISPATCHER_PARITY_LIMITS.maxCardBodyBytes) },
  { method: 'GET', pattern: /^\/api\/v1\/dispatcher\/lead(?:\?.*)?$/, handler: dispatcherParityReadRoute((host, authorized) => host.readLeadForRemote(authorized), 'dispatcher_lead_read_failed', NO_QUERY) },
  { method: 'POST', pattern: /^\/api\/v1\/dispatcher\/lead$/, handler: dispatcherParityWriteRoute((host, body, authorized) => host.setLeadForRemote(body, authorized), 'dispatcher_lead_set_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/dispatcher\/lead\/take-back$/, handler: dispatcherParityWriteRoute((host, body, authorized) => host.takeBackFromLeadForRemote(body, authorized), 'dispatcher_lead_take_back_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/dispatcher\/lead\/follow-again$/, handler: dispatcherParityWriteRoute((host, body, authorized) => host.followLeadAgainForRemote(body, authorized), 'dispatcher_lead_follow_again_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/dispatcher\/lead\/outbox$/, handler: dispatcherParityWriteRoute((host, body, authorized) => host.queueForLeadForRemote(body, authorized), 'dispatcher_lead_outbox_failed', DISPATCHER_PARITY_LIMITS.maxLeadOutboxBodyBytes) },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/]+)\/settings-details$/, handler: handleAgentSettingsDetailsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/?]+)\/(details)(\?.*)?$/, handler: handleAgentSettingsDetailsRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/?]+)\/(changes)(\?.*)?$/, handler: handleAgentSettingsDetailsRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/]+)\/files\/operation$/, handler: handleProjectFileOperationRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/files\/tree(\?.*)?$/, handler: handleProjectFilesTreeRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/files\/read(\?.*)?$/, handler: handleProjectFilesReadRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/(info)(\?.*)?$/, handler: handleGitReadRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/(log)(\?.*)?$/, handler: handleGitReadRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/(diff)(\?.*)?$/, handler: handleGitReadRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/(show-commit)(\?.*)?$/, handler: handleGitReadRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/(commit-diff)(\?.*)?$/, handler: handleGitReadRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/(branch-changes|branch-log|branch-file-patch|pull-request-info)(\?.*)?$/, handler: handleGitReadRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/(diff-numstat|head-sha|github-repo)(\?.*)?$/, handler: handleGitReadRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/list-worktrees(\?.*)?$/, handler: handleGitListWorktreesRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/]+)\/git\/(discard|push-branch|open-pull-request|stage|unstage|stage-all|unstage-all|commit|push|pull|checkout|stash|stash-pop)$/, handler: handleGitOperationRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/]+)\/sessions(\?.*)?$/, handler: handleSessionListRoute },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/([^/]+)\/sessions\/([^/]+)\/resume$/, handler: handleSessionResumeRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/]+)\/sessions\/([^/]+)\/transcript(\?.*)?$/, handler: handleSessionTranscriptRoute },
  { method: 'GET', pattern: /^\/api\/v1\/agents\/([^/]+)\/sessions\/([^/]+)\/summary(\?.*)?$/, handler: handleSessionSummaryRoute },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/([^/]+)\/permission-response$/, handler: handlePermissionResponseRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/]+)\/agents\/durable$/, handler: handleDurableCreationRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/]+)\/agents\/([^/]+)\/delete$/, handler: handleDurableDeleteRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/durable-config(?:\?.*)?$/, handler: agentConfigRoutes.readDurable },
  { method: 'PATCH', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/durable-config$/, handler: agentConfigRoutes.updateDurable },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/mcp-servers$/, handler: agentConfigRoutes.readMcpServers },
  { method: 'DELETE', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/skills\/([^/?]+)$/, handler: agentConfigRoutes.deleteSkill },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/config-breakdown(?:\?.*)?$/, handler: agentConfigRoutes.readBreakdown },
  { method: 'PATCH', pattern: /^\/api\/v1\/projects\/([^/?]+)\/plugins\/([^/?]+)\/agent-defaults$/, handler: agentConfigRoutes.updatePluginDefaults },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/plugins\/([^/?]+)\/managed-parts$/, handler: agentConfigRoutes.setPluginParts },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/plugins\/([^/?]+)\/managed-parts$/, handler: agentConfigRoutes.readPluginParts },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/source-skills\/([^/?]+)$/, handler: agentConfigRoutes.writeSourceSkill },
  { method: 'DELETE', pattern: /^\/api\/v1\/projects\/([^/?]+)\/source-skills\/([^/?]+)$/, handler: agentConfigRoutes.deleteSourceSkill },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/source-agent-templates\/([^/?]+)$/, handler: agentConfigRoutes.writeSourceTemplate },
  { method: 'DELETE', pattern: /^\/api\/v1\/projects\/([^/?]+)\/source-agent-templates\/([^/?]+)$/, handler: agentConfigRoutes.deleteSourceTemplate },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/bindings(?:\?.*)?$/, handler: connectionsParityReadRoute((host, authorized) => host.readBindings(authorized), 'connections_bindings_read_failed', NO_QUERY) },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/tool-connections(?:\?.*)?$/, handler: connectionsParityReadRoute((host, authorized) => host.readToolConnections(authorized), 'connections_tool_connections_read_failed', NO_QUERY) },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/dispatcher-links(?:\?.*)?$/, handler: connectionsParityReadRoute((host, authorized) => host.readDispatcherLinks(authorized), 'connections_dispatcher_links_read_failed', NO_QUERY) },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/sources(?:\?.*)?$/, handler: connectionsParityReadRoute((host, authorized, _match, query) => host.readConnectionSources(query.get('agentId'), authorized), 'connections_sources_read_failed', { required: ['agentId'] }) },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/card-targets(?:\?.*)?$/, handler: connectionsParityReadRoute((host, authorized, _match, query) => host.readCardTargets(query.get('agentId'), authorized), 'connections_card_targets_read_failed', { required: ['agentId'] }) },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/canvas-targets(?:\?.*)?$/, handler: connectionsParityReadRoute((host, authorized, _match, query) => host.readTargetCanvases(query.get('kind'), query.get('targetId'), authorized), 'connections_canvas_targets_read_failed', { required: ['kind', 'targetId'] }) },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/canvas-navigation(?:\?.*)?$/, handler: connectionsParityReadRoute((host, authorized, _match, query) => host.readCanvasNavigation(query.get('kind'), query.get('targetId'), query.get('projectId') ?? undefined, authorized), 'connections_canvas_navigation_read_failed', { required: ['kind', 'targetId'], optional: ['projectId'] }) },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/agent-target(?:\?.*)?$/, handler: connectionsParityReadRoute((host, authorized, _match, query) => host.readAgentTarget(query.get('agentId'), authorized), 'connections_agent_target_read_failed', { required: ['agentId'] }) },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/guidance(?:\?.*)?$/, handler: connectionsParityReadRoute((host, authorized, _match, query) => host.readConnectionGuidance(query.get('agentId'), query.get('targetId'), authorized), 'connections_guidance_read_failed', { required: ['agentId', 'targetId'] }) },
  { method: 'GET', pattern: /^\/api\/v1\/connections\/guidance\/tool-catalog(?:\?.*)?$/, handler: connectionsParityReadRoute((host, authorized, _match, query) => host.readConnectionToolCatalog(query.get('agentId'), query.get('targetId'), authorized), 'connections_tool_catalog_read_failed', { required: ['agentId', 'targetId'] }) },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/guidance\/preview$/, handler: connectionsParityPreviewRoute((host, body, authorized) => host.previewConnectionGuidanceForRemote(body, authorized), 'connections_guidance_preview_failed', CONNECTIONS_PARITY_LIMITS.maxGuidanceBodyBytes) },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/guidance$/, handler: connectionsParityWriteRoute((host, body, authorized) => host.saveConnectionGuidanceForRemote(body, authorized), 'connections_guidance_save_failed', CONNECTIONS_PARITY_LIMITS.maxGuidanceBodyBytes) },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/instructions$/, handler: connectionsParityWriteRoute((host, body, authorized) => host.setWireInstructionsForRemote(body, authorized), 'connections_instructions_set_failed', CONNECTIONS_PARITY_LIMITS.maxGuidanceBodyBytes) },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/card$/, handler: connectionsParityWriteRoute((host, body, authorized) => host.addCardConnectionForRemote(body, authorized), 'connections_card_add_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/make-two-way$/, handler: connectionsParityWriteRoute((host, body, authorized) => host.makeTwoWayForRemote(body, authorized), 'connections_make_two_way_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/disabled-tools$/, handler: connectionsParityWriteRoute((host, body, authorized) => host.setDisabledToolsForRemote(body, authorized), 'connections_disabled_tools_set_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/local-wake$/, handler: connectionsParityWriteRoute((host, body, authorized) => host.setLocalWakeForRemote(body, authorized), 'connections_local_wake_set_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/sources\/remove$/, handler: connectionsParityWriteRoute((host, body, authorized) => host.removeConnectionSourceForRemote(body, authorized), 'connections_source_remove_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/remote-tools$/, handler: connectionsParityWriteRoute((host, body, authorized) => host.setToolsAcrossMachinesForRemote(body, authorized), 'connections_remote_tools_set_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/remote-sources\/remove$/, handler: connectionsParityWriteRoute((host, body, authorized) => host.removeRemoteSourceForRemote(body, authorized), 'connections_remote_source_remove_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/bind$/, handler: connectionsParityWriteRoute((host, body, authorized) => host.bindWireForRemote(body, authorized), 'connections_bind_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/connections\/unbind$/, handler: connectionsParityWriteRoute((host, body, authorized) => host.unbindWireForRemote(body, authorized), 'connections_unbind_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/]+)\/agents\/([^/]+)\/worktree-status$/, handler: handleWorktreeStatusRoute },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/helpers(\?.*)?$/, handler: agentParityReadRoute((host, authorized, match, query) => host.readHelpers(match[1], match[2], query, authorized), 'list_helpers_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/dispose-checks$/, handler: agentParityReadRoute((host, authorized, match) => host.readDisposeChecks(match[1], match[2], authorized), 'dispose_checks_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/delete-helpers-preview(\?.*)?$/, handler: agentParityReadRoute((host, authorized, match, query) => host.readDeleteHelpersPreview(match[1], match[2], query, authorized), 'delete_helpers_preview_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/helper-access(\?.*)?$/, handler: agentParityReadRoute((host, authorized, match, query) => host.readHelperAccess(match[1], match[2], query, authorized), 'helper_access_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/grants$/, handler: agentParityReadRoute((host, authorized, match) => host.readAgentGrants(match[1], match[2], authorized), 'grants_read_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/cli-config-scopes(\?.*)?$/, handler: agentReadsParityRoute((host, authorized, match) => host.readCliConfigScopes(match[1], match[2], authorized), 'cli_config_scopes_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/grant-tools$/, handler: agentParityReadRoute((host, authorized) => host.readGrantTools(authorized), 'grant_tools_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agent-backup$/, handler: agentParityReadRoute((host, authorized, match) => host.readBackupInfo(match[1], authorized), 'backup_info_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/remove-disposed$/, handler: agentParityWriteRoute((host, body, authorized, match) => host.removeDisposed(match[1], match[2], body, authorized), 'remove_disposed_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/remove-disposed$/, handler: agentParityWriteRoute((host, body, authorized) => host.removeDisposedMany(body, authorized), 'remove_disposed_many_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/turn-off-orchestration$/, handler: agentParityWriteRoute((host, body, authorized, match) => host.turnOffOrchestration(match[1], match[2], body, authorized), 'turn_off_orchestration_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/agents\/([^/?]+)\/sessions\/([^/?]+)\/name$/, handler: agentParityWriteRoute((host, body, authorized, match) => host.updateSessionName(match[1], match[2], body, authorized), 'update_session_name_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/grants$/, handler: agentParityWriteRoute((host, body, authorized, match) => host.setAgentGrant(match[1], match[2], body, authorized), 'set_grant_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/grants\/reset$/, handler: agentParityWriteRoute((host, body, authorized, match) => host.resetAgentGrants(match[1], match[2], body, authorized), 'reset_grants_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/grants\/undo$/, handler: agentParityWriteRoute((host, body, authorized, match) => host.undoAgentGrantChange(match[1], match[2], body, authorized), 'undo_grant_change_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/agent-backup\/restore$/, handler: agentParityWriteRoute((host, body, authorized, match) => host.restoreFromBackup(match[1], body, authorized), 'restore_backup_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/repo-keys$/, handler: projectParityReadRoute((host, authorized) => host.readRepoKeys(authorized), 'project_repo_keys_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/check-git$/, handler: projectParityReadRoute((host, authorized, match) => host.checkGit(match[1], authorized), 'project_check_git_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/git-init$/, handler: projectParityWriteRoute((host, body, authorized, match) => host.gitInit(match[1], body, authorized), 'project_git_init_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/reorder$/, handler: projectParityWriteRoute((host, body, authorized) => host.reorderProjects(body, authorized), 'project_reorder_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/projects\/([^/?]+)\/clubhouse-files$/, handler: projectParityReadRoute((host, authorized, match) => host.listClubhouseFiles(match[1], authorized), 'project_clubhouse_files_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/state$/, handler: projectParityWriteRoute((host, body, authorized) => host.applyProjectState(body, authorized), 'project_state_apply_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/launch-wrapper$/, handler: projectParityWriteRoute((host, body, authorized, match) => host.writeLaunchWrapper(match[1], body, authorized), 'project_write_launch_wrapper_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/mcp-catalog$/, handler: projectParityWriteRoute((host, body, authorized, match) => host.writeMcpCatalog(match[1], body, authorized), 'project_write_mcp_catalog_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/default-mcps$/, handler: projectParityWriteRoute((host, body, authorized, match) => host.writeDefaultMcps(match[1], body, authorized), 'project_write_default_mcps_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/links$/, handler: projectParityWriteRoute((host, body, authorized) => host.applyProjectLinks(body, authorized), 'project_links_apply_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/reset$/, handler: projectParityWriteRoute((host, body, authorized, match) => host.resetProject(match[1], body, authorized), 'project_reset_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/imports\/retire-review$/, handler: projectParityWriteRoute((host, body, authorized) => host.reviewImportRetirement(body, authorized), 'project_import_retire_review_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/imports\/retire$/, handler: projectParityWriteRoute((host, body, authorized) => host.retireImport(body, authorized), 'project_import_retire_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/logging\/settings$/, handler: appParityReadRoute((host, authorized) => host.readLoggingSettings(authorized), 'logging_settings_read_failed') },
  { method: 'PATCH', pattern: /^\/api\/v1\/app\/logging\/settings$/, handler: appParityWriteRoute((host, body, authorized) => host.saveLoggingSettings(body, authorized), 'logging_settings_write_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/logging\/namespaces$/, handler: appParityReadRoute((host, authorized) => host.readLoggingNamespaces(authorized), 'logging_namespaces_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/theme$/, handler: appParityReadRoute((host, authorized) => host.readTheme(authorized), 'theme_read_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/theme$/, handler: appParityWriteRoute((host, body, authorized) => host.saveTheme(body, authorized), 'theme_write_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/orchestrators$/, handler: appParityReadRoute((host, authorized) => host.readOrchestratorSettings(authorized), 'orchestrator_settings_read_failed') },
  { method: 'PATCH', pattern: /^\/api\/v1\/app\/orchestrators$/, handler: appParityWriteRoute((host, body, authorized) => host.saveOrchestratorSettings(body, authorized), 'orchestrator_settings_write_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/orchestrators\/hook-server$/, handler: appParityWriteRoute((host, body, authorized) => host.setOrchestratorHookServer(body, authorized), 'orchestrator_hook_server_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/headless-settings$/, handler: appParityReadRoute((host, authorized) => host.readHeadlessSettings(authorized), 'headless_settings_read_failed') },
  { method: 'PATCH', pattern: /^\/api\/v1\/app\/headless-settings$/, handler: appParityWriteRoute((host, body, authorized) => host.saveHeadlessSettings(body, authorized), 'headless_settings_write_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/default-access$/, handler: appParityReadRoute((host, authorized) => host.readDefaultAccess(authorized), 'default_access_read_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/default-access$/, handler: appParityWriteRoute((host, body, authorized) => host.setDefaultAccess(body, authorized), 'default_access_write_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/orchestration-settings$/, handler: appParityReadRoute((host, authorized) => host.readOrchestrationSettings(authorized), 'orchestration_settings_read_failed') },
  { method: 'PATCH', pattern: /^\/api\/v1\/app\/orchestration-settings$/, handler: appParityWriteRoute((host, body, authorized) => host.saveOrchestrationSettings(body, authorized), 'orchestration_settings_write_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/session-settings$/, handler: appParityReadRoute((host, authorized) => host.readSessionSettings(authorized), 'session_settings_read_failed') },
  { method: 'PATCH', pattern: /^\/api\/v1\/app\/session-settings$/, handler: appParityWriteRoute((host, body, authorized) => host.saveSessionSettings(body, authorized), 'session_settings_write_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/experimental-settings$/, handler: appParityReadRoute((host, authorized) => host.readExperimentalSettings(authorized), 'experimental_settings_read_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/usage-summary(\?.*)?$/, handler: appParityReadRoute((host, authorized, _match, query) => host.readUsageSummary(query, authorized), 'usage_summary_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/update-status$/, handler: appParityReadRoute((host, authorized) => host.readUpdateStatus(authorized), 'update_status_read_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/feedback\/status$/, handler: appParityReadRoute((host, authorized) => host.readFeedbackStatus(authorized), 'feedback_status_read_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/feedback\/connect$/, handler: appParityWriteRoute((host, body, authorized) => host.connectFeedback(body, authorized), 'feedback_connect_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/feedback\/disconnect$/, handler: appParityWriteRoute((host, body, authorized) => host.disconnectFeedback(body, authorized), 'feedback_disconnect_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/feedback\/held\/release$/, handler: appParityWriteRoute((host, body, authorized) => host.releaseHeldFeedback(body, authorized), 'feedback_release_held_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/feedback\/held\/clear$/, handler: appParityWriteRoute((host, body, authorized) => host.clearHeldFeedback(body, authorized), 'feedback_clear_held_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/telemetry\/status$/, handler: telemetryParityReadRoute((host, authorized) => host.readStatus(authorized), 'telemetry_status_read_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/app\/telemetry\/preview$/, handler: telemetryParityReadRoute((host, authorized) => host.readPreview(authorized), 'telemetry_preview_read_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/azure$/, handler: telemetryParityWriteRoute((host, body, authorized) => host.saveAzure(body, authorized), 'telemetry_save_azure_failed', TELEMETRY_PARITY_SAVE_AZURE_MAX_BYTES) },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/azure\/clear$/, handler: telemetryParityWriteRoute((host, body, authorized) => host.clearAzure(body, authorized), 'telemetry_clear_azure_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/otlp$/, handler: telemetryParityWriteRoute((host, body, authorized) => host.saveOtlp(body, authorized), 'telemetry_save_otlp_failed', TELEMETRY_PARITY_SAVE_OTLP_MAX_BYTES) },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/otlp\/clear$/, handler: telemetryParityWriteRoute((host, body, authorized) => host.clearOtlp(body, authorized), 'telemetry_clear_otlp_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/filter$/, handler: telemetryParityWriteRoute((host, body, authorized) => host.setFilter(body, authorized), 'telemetry_set_filter_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/advanced$/, handler: telemetryParityWriteRoute((host, body, authorized) => host.setAdvanced(body, authorized), 'telemetry_set_advanced_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/test$/, handler: telemetryParityWriteRoute((host, body, authorized) => host.sendTest(body, authorized), 'telemetry_send_test_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/reset-id$/, handler: telemetryParityWriteRoute((host, body, authorized) => host.resetInstallId(body, authorized), 'telemetry_reset_id_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/clear-offline$/, handler: telemetryParityWriteRoute((host, body, authorized) => host.clearOfflineQueue(body, authorized), 'telemetry_clear_offline_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/delete-local-data$/, handler: telemetryParityWriteRoute((host, body, authorized) => host.deleteLocalData(body, authorized), 'telemetry_delete_local_data_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/app\/telemetry\/resume$/, handler: telemetryParityWriteRoute((host, body, authorized) => host.resumeExport(body, authorized), 'telemetry_resume_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/host-views(?:\?[^#]*)?$/, handler: groupParityReadRoute((host, authorized, _match, query) => host.listGroups(query, authorized), 'group_list_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/scope-options$/, handler: groupParityReadRoute((host, authorized) => host.scopeOptions(authorized), 'group_scope_options_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/coverage(?:\?[^#]*)?$/, handler: groupParityReadRoute((host, authorized, _match, query) => host.getCoverage(query, authorized), 'group_coverage_read_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/create-hosts$/, handler: groupParityReadRoute((host, authorized) => host.listCreateHosts(authorized), 'group_create_hosts_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/create-on-host$/, handler: groupParityWriteRoute((host, body, authorized) => host.createOnHost(body, authorized), 'group_create_on_host_failed', GROUP_PARITY_MEMBERSHIP_BODY_MAX_BYTES) },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/preview-auto-join$/, handler: groupParityPreviewRoute((host, body, authorized) => host.previewAutoJoin(body, authorized), 'group_preview_auto_join_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/host-view$/, handler: groupParityReadRoute((host, authorized, match) => host.getGroup(match[1], authorized), 'group_get_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/operations$/, handler: groupParityReadRoute((host, authorized, match) => host.operations(match[1], authorized), 'group_operations_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/retention$/, handler: groupParityReadRoute((host, authorized, match) => host.getRetention(match[1], authorized), 'group_retention_read_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/estimate-trim(?:\?[^#]*)?$/, handler: groupParityReadRoute((host, authorized, match, query) => host.estimateTrim(match[1], query, authorized), 'group_estimate_trim_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/membership$/, handler: groupParityReadRoute((host, authorized, match) => host.listMembers(match[1], authorized), 'group_members_read_failed') },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/roster$/, handler: groupParityReadRoute((host, authorized, match) => host.getRoster(match[1], authorized), 'group_roster_read_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/inject-message$/, handler: groupParityWriteRoute((host, body, authorized) => host.injectMessage(body, authorized), 'group_inject_message_failed', GROUP_PARITY_INJECT_BODY_MAX_BYTES) },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/dismiss-refusals$/, handler: groupParityWriteRoute((host, body, authorized, match) => host.dismissRefusals(match[1], body, authorized), 'group_dismiss_refusals_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/retention$/, handler: groupParityWriteRoute((host, body, authorized, match) => host.saveRetention(match[1], body, authorized), 'group_retention_save_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/auto-join-offer$/, handler: groupParityWriteRoute((host, body, authorized, match) => host.answerAutoJoinOffer(match[1], body, authorized), 'group_auto_join_offer_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/members\/add$/, handler: groupParityWriteRoute((host, body, authorized, match) => host.addMember(match[1], body, authorized), 'group_add_member_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/members\/exclude$/, handler: groupParityWriteRoute((host, body, authorized, match) => host.excludeMember(match[1], body, authorized), 'group_exclude_member_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/members\/confirm-unlinked$/, handler: groupParityWriteRoute((host, body, authorized, match) => host.confirmUnlinkedMembers(match[1], body, authorized), 'group_confirm_unlinked_members_failed', GROUP_PARITY_MEMBERSHIP_BODY_MAX_BYTES) },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/automatic-membership$/, handler: groupParityWriteRoute((host, body, authorized, match) => host.setAutomaticMembership(match[1], body, authorized), 'group_set_automatic_membership_failed') },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/?]+)\/own-grants$/, handler: handleGroupProjectOwnGrantRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/]+?)(\?.*)?$/, handler: handleGroupProjectGetRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/bulletin\/digest(\?.*)?$/, handler: handleGroupProjectDigestRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/bulletin\/topics\/([^/?]+)(\?.*)?$/, handler: (ctx, match) => handleGroupProjectMessagesRoute(ctx, match, false) },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/bulletin\/messages(\?.*)?$/, handler: (ctx, match) => handleGroupProjectMessagesRoute(ctx, match, true) },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/bulletin\/messages$/, handler: handleGroupProjectPostMessageRoute },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/roles\/operations\/([^/?]+)$/, handler: Object.assign(handleGroupProjectRolesRoute, { privateRead: true as const }) },
  { method: 'GET', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/roles$/, handler: Object.assign(handleGroupProjectRolesRoute, { privateRead: true as const }) },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/polling$/, handler: handleGroupProjectPollingRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/shoulder-tap$/, handler: handleGroupProjectShoulderTapRoute },
  { method: 'POST', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/roles$/, handler: Object.assign(handleGroupProjectRolesRoute, { privateRead: true as const }) },
  { method: 'DELETE', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/bulletin\/topics\/([^/]+)\/messages\/([^/]+)$/, handler: handleGroupProjectDeleteRoute },
  { method: 'DELETE', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/bulletin\/topics\/([^/?]+)$/, handler: handleGroupProjectDeleteRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/group-projects\/([^/]+)\/bulletin\/topics\/([^/]+)\/protection$/, handler: handleGroupProjectBulletinProtectionRoute },
  { method: 'POST', pattern: /^\/api\/v1\/inject-message$/, handler: handleGroupProjectInjectRoute },
  { method: 'PATCH', pattern: /^\/api\/v1\/group-projects\/([^/]+?)$/, handler: handleGroupProjectPatchRoute },
  { method: 'GET', pattern: /^\/api\/v1\/icons\/agent\/([^/?]+)(\?.*)?$/, handler: handleIconRoute },
  { method: 'GET', pattern: /^\/api\/v1\/icons\/project\/([^/?]+)(\?.*)?$/, handler: handleIconRoute },
  { method: 'POST', pattern: /^\/api\/v1\/terminals\/([^/?]+)\/file-drops$/, handler: handleTerminalFileDropRoute },
  { method: 'POST', pattern: /^\/api\/v1\/terminal-file-drops\/([^/?]+)\/chunks$/, handler: handleTerminalFileDropRoute },
  { method: 'POST', pattern: /^\/api\/v1\/terminal-file-drops\/([^/?]+)\/commit$/, handler: handleTerminalFileDropRoute },
  { method: 'GET', pattern: /^\/api\/v1\/terminal-file-drops\/([^/?]+)\/status$/, handler: handleTerminalFileDropRoute },
  { method: 'POST', pattern: /^\/api\/v1\/projects\/([^/?]+)\/files\/watches$/, handler: handleFileWatchRoute },
  { method: 'GET', pattern: /^\/api\/v1\/file-watches\/([^/?]+)\/events(?:\?.*)?$/, handler: handleFileWatchRoute },
  { method: 'DELETE', pattern: /^\/api\/v1\/file-watches\/([^/?]+)$/, handler: handleFileWatchRoute },
  ...(Object.keys(VOICE_ROUTES) as VoiceRouteKind[]).map((kind) => ({ ...VOICE_ROUTES[kind], handler: voiceRouteHandler(kind) })),
];
setAnnexRoutes(ANNEX_HTTP_ROUTE_TABLE);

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

  if (answeredPreflight(req, res, 'Authorization, Content-Type')) return;

  // Mobile bootstrap: only PIN pairing, only over TLS. All control remains authenticated.
  if (method === 'POST' && url === '/pair' && (req.socket as tls.TLSSocket).encrypted) {
    await handleTlsPair(req, res);
    return;
  }

  if (/^\/api\/v1\/mobile\/agent-artifacts(?:[/?]|$)/.test(url)) mobileArtifactHeaders(res);
  else if (url.startsWith('/api/v1/mobile/')) res.setHeader('Cache-Control', 'no-store');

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

/** Starts serving `principal` this machine's /ws stream as a virtual client. Null if there's no stream to serve. */
function subscribeReverse(principal: AnnexPrincipal, sink: annexControl.SubscriptionSink, snapshotVersions?: SnapshotVersions, features: readonly string[] = []): annexControl.SubscriptionHandle | null {
  const server = wss;
  if (!server || !tlsServer || principal.via !== 'reverse') return null;
  const selected = negotiateSnapshotVersion(snapshotVersions);
  if (selected === null) {
    sink.send(JSON.stringify({ type: 'snapshot:incompatible', payload: SNAPSHOT_VERSIONS }));
    return null;
  }
  const subscriber = new ReverseSubscriber(sink, () => { wss?.clients.delete(ws); });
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
/**
 * Largest WebSocket frame accepted (the ws default is 100 MiB). The biggest
 * legitimate message is a legacy clipboard:image: 10 MB of base64 plus its envelope.
 */
export const WS_MAX_PAYLOAD = 11 * 1024 * 1024;

const wsTelemetryHandshakes = new WeakMap<WebSocket, ReturnType<typeof telemetryHelloAck>>();

/** What a frame named, for the reply and log when its handler throws. */
interface WsFrameContext { type?: string; agentId?: string; sessionId?: string }

/**
 * Runs one frame from a paired peer (#4409), for a direct /ws socket and a reverse
 * subscription alike. If its handler throws, the frame is logged by type and a fixed
 * code (never its payload or the error text) and answered with an `error` frame:
 * `host_restarting` while a restart is preparing, `internal_error` otherwise.
 */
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

/** What a paired computer or phone may ask over its socket. All of it needs a pinned certificate, so nothing here is reached without one. */
const controlMessages: Record<string, (ws: WebSocket, payload: Record<string, unknown>, traceparent: string | undefined) => void> = {
  'pty:input': (ws, payload) => {
    const agentId = payload.agentId as string;
    // `binary` is one byte per character (xterm's onBinary, e.g. legacy mouse reports). It stands in for
    // `data`, so a desktop that doesn't know it ignores the message instead of UTF-8 encoding the bytes (#4669).
    const binary = payload.data === undefined && payload.binary !== undefined;
    const inputData = (binary ? payload.binary : payload.data) as string;
    if (!agentId || typeof inputData !== 'string') return;
    // eslint-disable-next-line no-control-regex -- Binary PTY input must contain only single-byte code points before it is forwarded.
    if (binary && !/^[\x00-\xff]*$/.test(inputData)) return;
    if (inputData.length > MAX_PTY_INPUT_SIZE) {
      sendPtyError(ws, 'pty:input', 'pty:input data exceeds 64KB limit', { agentId });
      return;
    }
    if (shells.isAnothers(ws, agentId)) {
      sendPtyError(ws, 'pty:input', 'session_not_found', { agentId });
      return;
    }
    // Paced per socket (#3681): written now if within budget, else in order as it refills.
    ptyInputPacerFor(ws).submit({ agentId, data: inputData, binary, identity: ptyManager.processIdentity(agentId) });
  },

  'pty:resize': (ws, payload) => {
    const agentId = payload.agentId as string;
    const cols = payload.cols as number;
    const rows = payload.rows as number;
    if (!agentId || typeof cols !== 'number' || typeof rows !== 'number') return;
    if (shells.isAnothers(ws, agentId)) {
      sendPtyError(ws, 'pty:resize', 'session_not_found', { agentId });
      return;
    }
    // Whole cells within the remote limits; otherwise the terminal keeps its size.
    if (!isSupportedRemotePtySize({ cols, rows })) {
      sendPtyError(ws, 'pty:resize', 'invalid_size', { agentId });
      return;
    }
    ptyManager.resize(agentId, cols, rows);
  },

  'clipboard:image': (ws, payload) => {
    const agentId = payload.agentId as string;
    const base64 = payload.base64 as string;
    const mimeType = payload.mimeType as string;
    if (typeof agentId !== 'string' || !agentId || typeof base64 !== 'string' || !base64 || typeof mimeType !== 'string' || !mimeType) return;
    // Limit to 10MB of base64 data (~7.5MB raw image)
    if (base64.length > CLIPBOARD_IMAGE_MAX_BASE64) {
      sendWsError(ws, 'clipboard:image data exceeds 10MB limit');
      return;
    }
    // Pasting writes into the PTY: another controller's shell is private, as for pty:input (#3613).
    if (shells.isAnothers(ws, agentId)) {
      sendPtyError(ws, 'clipboard:image', 'session_not_found', { agentId });
      return;
    }
    const refused = handleClipboardImage(agentId, base64, mimeType);
    if (refused) safeSend(ws, JSON.stringify({ type: 'error', payload: refused }));
  },

  'pty:spawn-shell': (ws, payload) => {
    withLifecycleSlot(ws, 'pty:spawn-shell', () => handleSpawnShellWs(ws, payload).catch((err) => {
      logFailure('core:annex', 'pty:spawn-shell failed', err, { projectId: payload.projectId }, 'error');
      sendPtyError(ws, 'pty:spawn-shell', 'internal_error', typeof payload.sessionId === 'string' ? { sessionId: payload.sessionId } : {});
    }));
  },

  'pty:close': (ws, payload) => {
    handleCloseShellWs(ws, payload);
  },

  'pty:reattach-shell': (ws, payload) => {
    withLifecycleSlot(ws, 'pty:reattach-shell', () => shells.reattach(ws, payload).catch((err) => {
      logFailure('core:annex', 'pty:reattach-shell failed', err, {}, 'error');
      shells.refuseReattach(ws, 'internal_error', typeof payload.sessionId === 'string' ? payload.sessionId : undefined);
    }), { code: 'busy', ...(typeof payload.sessionId === 'string' && { sessionId: payload.sessionId }) });
  },

  'pty:attach': (ws, payload) => {
    handleAttachWs(ws, payload).catch((err) => {
      logFailure('core:annex', 'pty:attach failed', err, { agentId: payload.agentId }, 'error');
      sendPtyError(ws, 'pty:attach', 'internal_error', typeof payload.agentId === 'string' ? { agentId: payload.agentId } : {});
    });
  },

  'agent:spawn': (ws, payload, traceparent) => {
    const projectId = payload.projectId as string;
    const prompt = payload.prompt as string;
    if (!projectId || !prompt) return;
    // Reuse the quick agent spawn logic
    withLifecycleSlot(ws, 'agent:spawn', () => findProjectById(projectId).then((project) => {
      if (!project) return sendWsError(ws, 'project_not_found');
      // The lookup awaited: nothing starts for a controller that lost its access meanwhile (#3613).
      if (!controlStillAllowed(ws)) return sendWsError(ws, 'authorization_revoked');
      return annexCommandFlow(traceparent, () => handleSpawnQuickAgentWs(ws, project, payload));
    }).catch((err) => {
      logFailure('core:annex', 'agent:spawn lookup failed', err, { projectId }, 'error');
      sendWsError(ws, 'internal_error');
    }));
  },

  'agent:wake': (ws, payload, traceparent) => {
    const agentId = payload.agentId as string;
    if (!agentId) return;
    withLifecycleSlot(ws, 'agent:wake', () => annexCommandFlow(traceparent, () => handleWakeAgentWs(ws, agentId, {
      resume: !!payload.resume,
      mission: payload.mission as string | undefined,
      model: payload.model as string | undefined,
    })));
  },

  'agent:kill': (ws, payload, traceparent) => {
    const agentId = payload.agentId as string;
    if (!agentId) return;
    withLifecycleSlot(ws, 'agent:kill', () => annexCommandFlow(traceparent, () => handleKillAgentWs(ws, agentId)));
  },

  'canvas:mutation': (ws, payload) => {
    // Apply canvas mutation server-side and broadcast the result directly
    // to controller clients.  Also forward to the local renderer so its
    // in-memory store stays in sync (this is the path that previously was
    // the *only* path, but it fails when the renderer's canvas store for
    // the target project isn't loaded).
    const projectId = typeof payload.projectId === 'string' ? payload.projectId : '';
    const canvasId = typeof payload.canvasId === 'string' ? payload.canvasId : '';
    const scope = typeof payload.scope === 'string' && payload.scope ? payload.scope : 'project';
    const rawMutation = payload.mutation;
    if (!canvasId) return;
    if (!isValidCanvasMutation(rawMutation)) {
      const mutationType = isRecord(rawMutation) && typeof rawMutation.type === 'string' ? rawMutation.type : 'unknown';
      appLog('core:annex', 'warn', 'Rejected invalid canvas mutation', {
        meta: { projectId, canvasId, mutationType },
      });
      safeSend(ws, JSON.stringify({
        type: 'canvas:mutation:error',
        payload: { projectId, canvasId, mutationType, message: 'invalid_canvas_mutation' },
      }));
      return;
    }
    const mutation: CanvasMutation = rawMutation;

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
  },

  'agent:reorder': (ws, payload) => {
    const projectId = payload.projectId as string;
    const orderedIds = payload.orderedIds as string[];
    if (!projectId || !Array.isArray(orderedIds)) return;
    findProjectById(projectId).then((project) => {
      if (!project) return sendWsError(ws, 'project_not_found');
      // Access is checked again inside the reorder, after its read and right before the new
      // order is accepted: nothing is reordered for a controller that lost its access meanwhile.
      agentConfig.reorderDurable(project.path, orderedIds, controlFence(ws)).then(() => {
        broadcastSnapshotRefresh();
        safeSend(ws, JSON.stringify({ type: 'agent:reorder:ack', payload: { projectId } }));
      }).catch((err) => {
        const revoked = err instanceof ControlRevokedError;
        sendWsError(ws, revoked ? 'authorization_revoked' : 'reorder_failed');
      });
    }).catch((err) => {
      logFailure('core:annex', 'agent:reorder lookup failed', err, { projectId }, 'error');
      sendWsError(ws, 'internal_error');
    });
  },
};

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
    // telemetry-exempt: logged as a warning by size only; the message is dropped.
    appLog('core:annex', 'warn', 'Malformed JSON in WebSocket message', {
      meta: { bytes: Buffer.byteLength(data) },
    });
    return;
  }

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

  if (type === 'client:backgrounding') {
    parkMobileSocket(ws, msg.payload);
    return;
  }
  if (type === 'client:foreground') {
    foregroundMobileSocket(ws, msg.payload);
    return;
  }
  if (parkedSockets.has(ws) && (type === 'mobile:replay' || type === 'replay')) return;

  if (type === 'mobile:replay') {
    recordReplay(replayToMobile(ws, msg.epoch, msg.since));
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
      const { type } = event;
      if (isEntityPatch(type)) {
        if (!wsProgressive.has(ws)) continue;
        if (handOffEntityPatch(ws, type, event.payload, event.seq, { ...(event.tc && { tc: event.tc }), replayed: true }, !heldFrames.get(ws)?.retrying)) continue;
        replayed = false;
        break;
      }
      if (!safeSend(ws, JSON.stringify({
        type,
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

  const control = typeof type === 'string' && Object.prototype.hasOwnProperty.call(controlMessages, type) ? controlMessages[type] : undefined;
  if (!isMtls && control) {
    recordControlDenied('ws');
    sendWsError(ws, 'Control messages require mTLS authentication');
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

  control?.(ws, payload, traceparent);
}

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

/**
 * Time allowed for a whole request, headers and body: an image upload over a slow phone link fits.
 * Counted from a request's first byte, so the idle time before it on a kept connection doesn't.
 */
const ANNEX_REQUEST_TIMEOUT_MS = 120_000;
/** How long an idle connection stays open for the next request, so a phone doesn't repeat the TLS handshake. */
const ANNEX_KEEP_ALIVE_TIMEOUT_MS = 90_000;
/** Above the keep-alive, or Node can close a kept connection as its next request arrives, and within the whole request's limit. */
const ANNEX_HEADERS_TIMEOUT_MS = 95_000;
/** TCP keep-alive on accepted sockets: a peer that vanished is noticed, and a quiet one keeps its NAT entry. */
const ANNEX_TCP_KEEP_ALIVE_MS = 15_000;

/** How long one set of TLS session ticket keys is used. Tickets from the set before do a full handshake. */
const TLS_TICKET_KEY_ROTATION_MS = 60 * 60 * 1000;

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
  server.on('connection', (socket: import('net').Socket) => {
    if (!isCurrentServer(server)) {
      socket.destroy();
      return;
    }
    if (typeof socket.setKeepAlive === 'function') socket.setKeepAlive(true, ANNEX_TCP_KEEP_ALIVE_MS);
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

/** The main port's server: TLS that asks each peer for its certificate. */
function createSecureServer(identity: annexIdentity.AnnexIdentity): https.Server {
  // HTTP/1.1 on purpose. http2.createSecureServer({ allowHTTP1: true }) does pass upgrades and client
  // certificates through, but its responses have no `destroyed`, which the checks before a write rely
  // on, and requestTimeout and keepAliveTimeout don't bound an HTTP/2 stream or session.
  const server = https.createServer(annexTls.createTlsServerOptions(identity), (req, res) => {
    if (!isCurrentServer(server)) {
      req.socket.destroy();
      return;
    }
    return handleRequest(req, res);
  });
  // Bound how long a request may take to arrive, so none can be held open indefinitely.
  server.keepAliveTimeout = ANNEX_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = ANNEX_HEADERS_TIMEOUT_MS;
  server.requestTimeout = ANNEX_REQUEST_TIMEOUT_MS;
  return server;
}

/** Decides who a WebSocket upgrade is from and what it is for, and refuses it here or hands the socket on. */
function handleUpgrade(mainServer: http.Server | https.Server, websocketServer: WebSocketServer, req: http.IncomingMessage, socket: import('stream').Duplex, head: Buffer): void {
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
    configureMobileResume(ws, urlObj.searchParams);
    websocketServer.emit('connection', ws, req);
  });
}

/** Serves one /ws client from connection to close, whether over its own socket or a reverse subscription. */
function serveSocket(ws: WebSocket): void {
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
  holdFirstFrames(ws);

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
  const reattachedLease = reattachBackgroundLease(ws);
  if (lockingSockets.has(ws) && !reattachedLease) {
    const fingerprint = wsPeerFingerprints.get(ws);
    const peer = lockPeer;
    // Track the latest connecting controller as lock owner.
    setSessionPauseOwner(fingerprint || null);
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
    tier2Waiters.delete(ws);
    const receipt = tier2Receipts.get(ws);
    if (receipt) receipt.closed = true;
    appLog('core:annex', 'info', 'WebSocket client disconnected', {
      meta: { code },
    });
    reportClientCounts();
    shells.disconnected(ws, code === PEER_REVOKED_CLOSE_CODE);
    if (!parkedSockets.has(ws)) releaseSocketLock(ws);
  });

  // Listen for client messages (replay requests). A reverse subscription only receives (#3613 P4):
  // its virtual client gets no path into the /ws handlers at all.
  if (!reverseSockets.has(ws)) {
    ws.on('message', (data) => {
      // Any frame proves the client is there, though its pong is stuck behind a slow link's traffic.
      heartbeat.markAlive();
      runWsFrame(ws, data.toString());
    });
  }

  const offer = wsResumeOffers.get(ws);
  if (offer) resumeMobileSocket(ws, offer.epoch, offer.since, { offer, reattachedLease: !!reattachedLease, needsSnapshot: reattachedLease?.needsSnapshot || owesTier2(ws, offer.since), snapshot: reattachedLease?.snapshot });
  else {
    firstSnapshotWaiters.add(ws);
    sendFirstSnapshot(ws);
  }
}

/** Once a minute: new TLS ticket keys when they are due, and everything whose time is up. */
function startEvictionSweep(): void {
  let ticketKeysSetAt = Date.now();
  staleEvictionInterval = setInterval(() => {
    if (tlsServer && Date.now() - ticketKeysSetAt >= TLS_TICKET_KEY_ROTATION_MS) {
      ticketKeysSetAt = Date.now();
      tlsServer.setTicketKeys(randomBytes(48));
    }
    eventReplay.evictStale();
    prunePatchedAgents();
    prunePins();
    dropUnconnectedPeers();
  }, 60_000);
}

function startServer(strict = false): Promise<void> {
  reclaimTerminalDropStorage();
  if (tlsServer || httpServer) {
    appLog('core:annex', 'debug', 'Annex server start() called but already running');
    if (strict) throw new Error('Annex is already starting or running; secure readiness for this change cannot be confirmed.');
    return Promise.resolve();
  }
  nextServerGeneration();

  appLog('core:annex', 'info', 'Annex server starting...');
  const serverStartMs = Date.now();
  const networkProfile = annexNetworkProfile(process.env, annexSettings.getSettings().loopbackOnly);
  setBoundHost(networkProfile.host);

  // Generate identity on first enable (lazy creation)
  const identity = annexIdentity.getOrCreateIdentity();
  appLog('core:annex', 'info', 'Annex identity ready', {
    meta: { fingerprint: identity.fingerprint },
  });

  rotatePin('start', false);

  // --- Pairing server (plain HTTP): identity hint only; pairing itself is on the TLS port ---
  setPairingServer(http.createServer(handlePairingRequest));
  trackServer(pairingServer);

  // --- Main server (TLS with mTLS) ---
  try {
    setTlsServer(createSecureServer(identity));
  } catch (err) {
    logFailure('core:annex', 'TLS server creation failed; Annex will not serve anything until it can start securely', err, {}, 'error');
    setTlsServer(null);
    if (strict) throw err;
    recordTlsFallback();
  }

  // Without TLS the main port only says so: no authenticated route or WebSocket is served over plain HTTP.
  const mainServer = tlsServer || http.createServer(handleTlsUnavailable);
  if (!tlsServer) {
    httpServer = mainServer as http.Server;
  }
  trackServer(mainServer);

  const websocketServer = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD, perMessageDeflate: WS_DEFLATE_OPTIONS });
  setWebSocketServer(websocketServer);

  mainServer.on('upgrade', (req, socket, head) => handleUpgrade(mainServer, websocketServer, req, socket, head));

  wss.on('headers', (headers) => { headers.push(`X-Clubhouse-Server: ${serializeAnnexClientHeader(localAnnexClientInfo())}`); });

  wss.on('connection', serveSocket);

  forwardAppEvents();
  startEvictionSweep();

  // Shell authorization is swept independently of each client's liveness.
  heartbeatSweep.start();

  // Start both servers
  const listening = new Set<'main' | 'pairing'>();

  const publishBonjour = () => {
    if (listening.size < 2) return;
    rememberBoundPorts();
    // Settings says "Advertising" instead of "Starting..." from here on.
    const tellWindows = () => broadcastToAllWindows(IPC.ANNEX.STATUS_CHANGED, getStatus());
    if (networkProfile.advertise) advertise(identity.fingerprint, tellWindows);
    else tellWindows();
  };
  setRepublishBonjour(publishBonjour);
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

  setListenerPortsMoved({});
  const listen = (which: 'main' | 'pairing', server: http.Server | https.Server, preferredPort: number, failed: string, bound: (port: number) => void) =>
    listenPreferringPort(listenServer(server, networkProfile.host), preferredPort, (moved) => {
      // Diagnosed only (#3608): whatever holds the port is left alone.
      setListenerPortsMoved({ ...listenerPortsMoved, [which]: { preferred: moved.preferred, bound: moved.bound } });
      appLog('core:annex', 'warn', `Annex ${which} port ${moved.preferred} was unavailable; listening on ${moved.bound} instead`, { meta: { code: moved.code } });
    }).then((port) => {
      if (!isCurrentServer(server)) {
        if (strict) throw new Error(`Annex stopped or changed while its ${which} listener was binding.`);
        return;
      }
      bound(port);
      appLog('core:annex', 'info', `Annex ${which} server listening on ${networkProfile.host}:${port} (${which === 'main' && tlsServer ? 'TLS' : 'HTTP'})`);
      listening.add(which);
      if (listening.size === 2) recordServerStarted(serverStartMs, !!tlsServer);
      publishBonjour();
    }).catch((err) => {
      if (isCurrentServer(server)) {
        logFailure('core:annex', failed, err, {}, 'error');
        annexStatusChanged();
      }
      if (strict) throw err;
    });
  const mainListening = listen('main', mainServer, lastPorts.mainPort, 'Annex main server failed to listen', setServerPort);
  const pairingListening = listen('pairing', pairing, lastPorts.pairingPort, 'Annex pairing server failed to listen', setPairingPort);
  return Promise.all([mainListening, pairingListening]).then(() => {
    if (!strict) return;
    const currentProfile = annexNetworkProfile(process.env, annexSettings.getSettings().loopbackOnly);
    if (mainServer !== tlsServer || pairing !== pairingServer || !tlsServer.listening || !pairing.listening
      || !serverPort || !pairingPort || boundHost !== currentProfile.host || currentProfile.advertise !== networkProfile.advertise) {
      throw new Error('Annex secure listener readiness or network profile changed before confirmation.');
    }
  });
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
    logFailure('core:annex', 'Failed to remember Annex ports', err);
  });
}

export function stop(): void {
  resetControllerChatReads();
  clearAgentLookupCache();
  nextServerGeneration();
  // Annex off: no paired device keeps a call here, starting or live, and none is authorized until it is on again.
  endAllVoiceCalls();
  stopFileWatches();
  privateStreamScopes.clear();
  for (const cancel of pendingListens) cancel();
  // Unsubscribe from event bus
  unsubscribeEventBus();
  stopSnapshots();
  clearMobileSettingsCaches();
  forgetNetworkTold();
  resetFrameLogs();

  if (staleEvictionInterval) {
    clearInterval(staleEvictionInterval);
    staleEvictionInterval = null;
  }

  heartbeatSweep.stop();
  for (const lease of backgroundLeases.values()) endBackgroundLease(lease);
  for (const heartbeat of wsLiveness.values()) heartbeat.stop();
  wsLiveness.clear();

  annexEventBus.setActive(false);

  // Controllers' shells end with their connections, which end here, and none waits detached (#3843).
  shells.endAll();

  // Close all WebSocket clients
  if (wss) {
    for (const client of wss.clients) {
      try { client.close(); } catch (err) {
        // telemetry-exempt: logged at debug; the socket is being closed for shutdown.
        logFailure('core:annex', 'Failed to close WebSocket client during shutdown', err, {}, 'debug');
      }
    }
    wss.close();
    setWebSocketServer(null);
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
  setRepublishBonjour(null);
  republishLater.clear();
  unpublishBonjour();

  // Close servers
  if (tlsServer) {
    tlsServer.close();
    setTlsServer(null);
  }
  if (httpServer) {
    httpServer.close();
    httpServer = null;
  }
  if (pairingServer) {
    pairingServer.close();
    setPairingServer(null);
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

  setServerPort(0);
  setPairingPort(0);
  setBoundHost('');
  stopPairing();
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
  mobileStarts.cancelAll();

  flushPeerObservations();
  appLog('core:annex', 'info', 'Annex server stopped');
}

/** The ports Annex's listeners are bound to right now (#3608); none while it isn't listening. */
export function liveListenerPorts(): { mainPort?: number; pairingPort?: number } {
  return { ...(serverPort > 0 && { mainPort: serverPort }), ...(pairingPort > 0 && { pairingPort }) };
}

onPairingRetired((ended) => {
  // Only Reset Annex says every pairing ended, and it stops this server first: no connection is left to end.
  if (ended === EVERY_PAIRING) return;
  endConnectionsOfEndedPairing(ended.fingerprint, ended.incarnation);
});

/** @internal Exposed for testing only. */
export const _testing = {
  setVoiceDeviceEndedProbe,
  handleAgentRuntimeRoute,
  handleSessionResumeRoute,
  handleManagedRemoteRoute,
  handleManagedStatusBatchRoute,
  handleDurableDeleteRoute,
  controllerSurface,
  mobileEpoch: () => mobileCommands.epoch,
  configureMobileResume,
  PROJECTS_CHANGED_DEBOUNCE_MS,
  SNAPSHOT_REFRESH_DEBOUNCE_MS,
  /** Runs a refresh that's waiting out its debounce, as if the wait were over. */
  flushSnapshotRefresh() { if (refreshDebounce.isPending()) refreshSnapshotNow(); },
  clearSettingsCaches: clearMobileSettingsCaches,
  get tlsServer() { return tlsServer; },
  HELD_FRAMES_MAX,
  wsIconRefs,
  wsClientKinds,
  snapshotFrame,
  deliverFirstSnapshot,
  wsSnapshotVersions,
  SNAPSHOT_RETRY_DELAYS_MS,
  SNAPSHOT_BUILD_TIMEOUT_MS,
  SNAPSHOT_OVERSIZE_RETRY_MS,
  SNAPSHOT_OVERSIZE_RECHECK_MS,
  ICON_RETRY_REFRESH_MAX,
  ICON_RETRY_REFRESH_DELAY_MS,
  patchedAgents,
  withdrawnAgents,
  heldBytes: (ws: WebSocket) => heldFrames.get(ws)?.bytes,
  holdForTest(ws: WebSocket, data: string) {
    const held = heldFrames.get(ws);
    if (held) holdFrame(held, data);
  },
  safeSendForTest: (ws: WebSocket, data: string) => safeSend(ws, data),
  broadcastForTest: (message: object) => broadcastWs(message),
  resetFrameLogs,
  runMobileCommand,
  readBody,
  authenticatePeer,
  PIN_TTL_MS,
  /** Harness only: the PIN stays usable after pairing, so many clients can pair with one printed PIN. */
  setPinReusable,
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
  shellOwners: shells.owners,
  detachedShells: shells.detached,
  shellTombstones: shells.tombstones,
  addShellTombstone: shells.addTombstone.bind(shells),
  endUnauthorizedDetachedShells: () => shells.endUnauthorized(),
  sameDevice,
  MAX_SHELL_TOMBSTONES_PER_DEVICE,
  SHELL_REATTACH_GRACE_MS,
  get wss() { return wss; },
  get heartbeatRunning() { return heartbeatSweep.isRunning(); },
  get trackedQuickAgents() { return trackedQuickAgents; },
  quickAgentCleanupTimers,
  releaseMtlsLockIfLastClient,
  get sessionPauseOwner() { return sessionPauseOwner; },
  setSessionPauseOwner,
  resetSessionPauseOwner() { setSessionPauseOwner(null); setSessionPaused(false); },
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
