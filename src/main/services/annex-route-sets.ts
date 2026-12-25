/** Groups of routes that have files of their own, set up with what this server knows: files and Git, sessions, the network between computers, chat content and uploads. */
import { IPC } from '../../shared/ipc-channels';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { findMobileAgent, findProjectById } from './annex-agent-lookup';
import { getAgentExecutionMode, isAgentRunning, noteAgentActivity } from './annex-agent-status';
import { reauthorize, stillAuthorized } from './annex-authorizer';
import { createChatContentRoutes } from './annex-chat-content-routes';
import { createGitOperationRoutes } from './annex-git-operation-routes';
import { createHostOperationRoutes } from './annex-host-operation-routes';
import { broadcastAndBuffer } from './annex-live-frames';
import { createNetworkRoutes } from './annex-network-routes';
import { createParityRoutes } from './annex-parity-routes';
import { callerOf, pairingRequestFence, readJsonBody, refuseIfAccessEnded } from './annex-peer-auth';
import * as annexPeers from './annex-peers';
import { quickAgentWireFields, setTrackedQuickAgent, trackedQuickAgents, untrackQuickAgent } from './annex-quick-agents';
import { reverseRequestLive } from './annex-reverse-io';
import { type AnnexRouteContext, boundedErrorMeta } from './annex-route';
import { createSessionRoutes } from './annex-session-routes';
import { broadcastAgentChange, broadcastSnapshotRefresh } from './annex-snapshot';
import { authorizerDeps, controllerSurface, findPairedPeer, humanPairings, mobileCommands, mobileSessionPeers, serverGeneration, tlsServer } from './annex-sockets';
import { refusedAsDispatcherHelper } from './annex-terminals';
import { createUploadRoutes } from './annex-upload-routes';
import { appLog } from './log-service';
import { MobileAgentStarts } from './mobile-agent-starts';
import { MobileAttachmentService } from './mobile-attachments';
import { OperationReceipts } from './operation-receipts';
import { withSettingsSurface } from './settings-audit';

// Pairing port (plain HTTP): POST /pair, GET /api/v1/identity, OPTIONS
export const operationReceipts = new OperationReceipts();
export const mobileAttachments = new MobileAttachmentService();

export const mobileStarts = new MobileAgentStarts({
  isRunning: isAgentRunning,
  executionMode: getAgentExecutionMode,
  trustOf: (fingerprint) => { const peer = findPairedPeer(fingerprint); return peer && JSON.stringify([annexPeers.trustOf(peer), peer.kind]); },
  quickStarting(entry) {
    setTrackedQuickAgent(entry.id, entry);
    broadcastAndBuffer('agent:spawned', quickAgentWireFields(entry));
  },
  quickStarted(entry) {
    broadcastToAllWindows(IPC.ANNEX.AGENT_SPAWNED, { ...quickAgentWireFields(entry), headless: getAgentExecutionMode(entry.id) === 'headless' });
    broadcastSnapshotRefresh();
  },
  quickFailed(agentId) {
    untrackQuickAgent(agentId);
    broadcastSnapshotRefresh();
  },
  savedStarted(projectId, agentId) {
    noteAgentActivity(agentId);
    broadcastAndBuffer('agent:woken', { agentId, source: 'annex-mobile' });
    broadcastAgentChange(projectId, agentId);
  },
});

export const { hostOperationRoute, hostOperationRows, managedSkillStageRoute, managedMcpStageRoute } = createHostOperationRoutes({
  callerOf, findPeer: findPairedPeer, surfaceOf: controllerSurface, refreshSnapshot: () => broadcastSnapshotRefresh(),
});

export const {
  handleGitListWorktreesRoute, handleGitOperationRoute, handleGitReadRoute, handleOperationCapabilitiesRoute,
  handleOperationReceiptRoute, replyToOperation,
} = createGitOperationRoutes({
  receipts: operationReceipts,
  capturePairing: (fingerprint) => humanPairings.capture(fingerprint),
  captureServerRun: () => {
    const server = tlsServer, generation = serverGeneration;
    return () => tlsServer === server && serverGeneration === generation;
  },
  reauthorize: (principal) => reauthorize(principal, authorizerDeps),
  requestLive: reverseRequestLive,
  findProject: findProjectById,
  findPeer: findPairedPeer,
  surfaceOf: controllerSurface,
  readJsonBody,
});

export const { handleSessionListRoute, handleSessionResumeRoute, handleSessionTranscriptRoute, handleSessionSummaryRoute } = createSessionRoutes({
  controls: (principal) => stillAuthorized(principal, authorizerDeps),
  findMobileAgent, findProjectById, refusedAsDispatcherHelper, refuseIfAccessEnded, broadcastAgentChange,
});

export const parityRoutes = createParityRoutes<AnnexRouteContext>({
  callerOf,
  asCaller(fingerprint, run) { const peer = findPairedPeer(fingerprint); return withSettingsSurface(peer ? controllerSurface(peer) : 'annex_desktop', fingerprint, run); },
  failed: (family, route, error) => appLog('core:annex', 'warn', `Annex ${family} failed`, { meta: { route, ...boundedErrorMeta(error) } }),
});

export const {
  agentCallPeer, handleGroupProjectNetworkRoute, handleHeldMessageRoute, handleNetworkAgentCallRoute,
  handleNetworkAgentDeliveryCapabilitiesRoute, handleNetworkAgentReceiptRoute, handleNetworkArtifactRoute,
  handleNetworkConnectionsRoute, handleNetworkHandoffTransferRoute, handleNetworkHandoffsRoute,
  handleReplicaNetworkRoute, networkProbeRoute,
} = createNetworkRoutes({
  callerOf,
  serverRun: () => tlsServer ? serverGeneration : null,
  controls: (principal) => stillAuthorized(principal, authorizerDeps),
  requestLive: reverseRequestLive,
  pairingFence: pairingRequestFence,
  findPeer: findPairedPeer,
  isSessionPeer: (fingerprint) => mobileSessionPeers.has(fingerprint),
});

export const {
  handleMobileArtifactContentRoute, handleMobileArtifactInboxRoute, handleMobileContentRoute, handleMobileFullEventRoute,
  handleMobileImportLocalImageRoute, handleMobileLinkRoute, handleMobileRetryHandshakeRoute, handleMobileStatRoute,
  handleRunTranscriptRoute, handleSentFileRoute,
} = createChatContentRoutes({
  callerOf,
  epoch: () => mobileCommands.epoch,
  controls: (principal) => stillAuthorized(principal, authorizerDeps),
  findAgent: findMobileAgent,
  isQuickAgent: (agentId) => trackedQuickAgents.has(agentId),
  parityRoutes,
});

export const uploadRoutes = createUploadRoutes({
  attachments: mobileAttachments,
  callerOf: (ctx) => callerOf(ctx),
  serverRun: () => mobileCommands.epoch,
  controls: (principal) => stillAuthorized(principal, authorizerDeps),
  requestLive: reverseRequestLive,
  findAgent: findMobileAgent,
  quickAgent: (agentId) => trackedQuickAgents.get(agentId),
  findPeer: findPairedPeer,
  surfaceOf: controllerSurface,
});
