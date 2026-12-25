/** Every call this computer makes to a paired one, set up with the client's one way of sending a request. */
import { randomBytes } from 'crypto';
import { WebSocket } from 'ws';
import { DESKTOP_REMOTE_COMMANDS } from '../../shared/desktop-mobile-commands';
import { HANDOFF_ARTIFACT_LIMITS, HANDOFF_ARTIFACT_ROUTES } from '../../shared/handoff-artifacts';
import { OPERATION_REFUSAL_HEADER } from '../../shared/operation-receipt';
import type { RemoteFileWatchUpdate } from '../../shared/remote-file-watch';
import type { HandoffPolicyChange, HandoffPolicyIntent } from '../../shared/remote-handoff-policy';
import type { RelationshipAction, RelationshipAdmission, RelationshipSelection } from '../../shared/remote-relationships';
import { ATTR } from '../../shared/telemetry/attributes';
import type { LocalTerminalDropOperation, TerminalDropManifest } from '../../shared/terminal-file-drop';
import type { VoiceBrokerHeartbeat } from '../../shared/voice-broker';
import { currentTraceparent, tel } from '../telemetry/facade';
import { agentCalls } from './annex-agent-call-client';
import { readRemoteMcpServers, readRemoteProjectConfigBreakdown } from './annex-agent-config-parity-client';
import { agentParityCalls } from './annex-agent-parity-client';
import { readRemoteCliConfigScopes } from './annex-agent-reads-client';
import { appParityCalls } from './annex-app-parity-client';
import { appRequestCalls } from './annex-app-requests-client';
import { boardCalls } from './annex-board-client';
import { importRemoteChatImage, previewRemoteChatFile, resolveRemoteChatLink, retryRemoteChatHandshake, statRemoteChatPaths } from './annex-chat-files';
import { readRemoteChatMedia, uploadRemoteChatFile, uploadRemoteChatImage } from './annex-chat-images';
import { controllerReadTrust, directSatelliteReady, reverseControllerReadReady, type SatelliteRequestLease, satelliteStreamCurrent } from './annex-client-reach';
import { type SatelliteConnectionInternal, satelliteFor, satellites } from './annex-client-satellites';
import {
  captureDetailsRead, commandClient, privateScopeRetireListeners, privateStreamScopes, remoteTerminals, requestSatelliteRaw, satelliteHttpsRequest,
  satelliteJson, satelliteRequestCurrent, snapshotAdmissionCurrent,
} from './annex-client-streams';
import * as annexControl from './annex-control';
import { onDevicePresenceChanged } from './annex-device-signal';
import { readRemoteDurableConfig, updateRemoteDurableConfig } from './annex-durable-config-client';
import { fileCalls } from './annex-files-client';
import { gitCalls } from './annex-git-client';
import * as annexIdentity from './annex-identity';
import { AnnexOperationClient } from './annex-operation-client';
import { savedPairingIncarnation } from './annex-pairing-incarnation';
import { parsePairingUrl } from './annex-pairing-url';
import { withTransport } from './annex-parity-call';
import * as annexPeers from './annex-peers';
import {
  deleteRemoteSourceAgentTemplate, deleteRemoteSourceSkill, readRemotePluginManagedParts, setRemotePluginManagedParts,
  updateRemotePluginAgentDefaults, writeRemoteSourceAgentTemplate, writeRemoteSourceSkill,
} from './annex-plugin-agent-config-client';
import { projectParityCalls } from './annex-project-parity-client';
import type { RemoteBufferSnapshot } from './annex-remote-terminals';
import { reviewedCalls } from './annex-reviewed-client';
import type { DocumentScope, ReviewTransport } from './annex-reviewed-operations';
import { readRemoteRunTranscript, readRemoteRunTranscriptFrom, readRemoteRunTranscriptInfo, readRemoteRunTranscriptPage } from './annex-run-transcript-client';
import { selectedHostErrorCode, selectedHostRequest } from './annex-selected-host-request';
import * as annexSettings from './annex-settings';
import { telemetryParityCalls } from './annex-telemetry-parity-client';
import * as annexTls from './annex-tls';
import { HandoffArtifactError } from './handoff-artifact-errors';
import { appLog } from './log-service';
import { readWatchResponse, RemoteFileWatchClient } from './remote-file-watch-client';
import { HandoffPolicyClient } from './remote-handoff-policy-client';
import { RemoteRelationshipClient } from './remote-relationships-client';
import { type LocalTerminalDropIntent, TerminalDropClient } from './terminal-file-drop-client';

/**
 * Send a message to a satellite's WebSocket.
 * Returns an object with `sent` status and optional error context.
 */
export function sendToSatellite(fingerprint: string, message: Record<string, unknown>): { sent: boolean; error?: string } {
  if (message.type === 'pty:reattach-shell') {
    const sessionId = (message.payload as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof sessionId === 'string') {
      remoteTerminals.startReattach(fingerprint, sessionId);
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
    if (sat.link.socket?.readyState === WebSocket.OPEN) sat.link.socket.send(JSON.stringify(message));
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
  return (await remoteTerminals.snapshot(fingerprint, agentId)).data;
}

/**
 * `requestPtyBuffer` with the seq the buffer includes, matching the `seq` on
 * forwarded `pty:data` events (#2324).
 */
export function requestPtyBufferSnapshot(fingerprint: string, agentId: string): Promise<RemoteBufferSnapshot> {
  return remoteTerminals.snapshot(fingerprint, agentId);
}

/**
 * A JSON array read from a satellite, on whichever route it has (#4406): through
 * requestSatelliteRaw, so it settles, has a deadline and ends with the connection.
 * Anything but a 200 with JSON is an empty list, as these reads always gave.
 */
async function requestSatelliteArray(fingerprint: string, path: string, label: string): Promise<unknown[]> {
  if (satelliteFor(fingerprint)?.state !== 'connected' && !reverseControllerReadReady(fingerprint)) return [];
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

// Its group projects and their boards.
export const {
  requestBulletinDigest, requestBulletinTopicMessages, requestBulletinAllMessages, requestBulletinPostMessage, requestDeleteMessage, requestDeleteTopic,
  requestSetTopicProtection, requestGroupProjectGet, requestGroupProjectUpdate, requestGroupProjectSetPolling, requestShoulderTap, requestInjectMessage,
} = boardCalls(satelliteHttpsRequest, requestSatelliteArray);

// Object identity is private too: replacing a same-id satellite must not revive an old view.
const satelliteIdentities = new WeakMap<SatelliteConnectionInternal, string>();
function satelliteIdentity(satellite: SatelliteConnectionInternal): string {
  let identity = satelliteIdentities.get(satellite);
  if (!identity) { identity = randomBytes(16).toString('hex'); satelliteIdentities.set(satellite, identity); }
  return identity;
}
/** The connection a request to this host would use now, or undefined when there is none. */
function captureTransport(host: string): SatelliteRequestLease | undefined {
  const fingerprint = host.toLowerCase(), satellite = satelliteFor(fingerprint);
  const via = directSatelliteReady(fingerprint) ? 'direct' : reverseControllerReadReady(fingerprint) ? 'reverse' : undefined;
  return via && { fingerprint, via, trust: controllerReadTrust(fingerprint), satellite,
    connectionEpoch: satellite ? remoteTerminals.connection(satellite.id) : 0, linkEpoch: annexControl.getAcceptedLinkEpoch(fingerprint), controller: new AbortController() };
}
function captureForReview(host: string): ReviewTransport | undefined {
  const lease = captureTransport(host);
  return lease && { host: lease.fingerprint, current: () => satelliteRequestCurrent(lease),
    identity: () => [lease.fingerprint, lease.via, lease.trust, lease.satellite && satelliteIdentity(lease.satellite), lease.connectionEpoch, lease.via === 'reverse' ? lease.linkEpoch : 0] };
}
/** Main-only physical document witness. The nonce is never accepted from a renderer or sent to a host. */
export type InstructionDocumentScope = DocumentScope;
export type GroupBoardWindowScope = DocumentScope;

// Its files, its app, and the calls agents make to agents there.
export const agentCallClient = agentCalls({ send: requestSatelliteRaw, sendJson: satelliteJson, connectionOf: deliveryConnection });
export const {
  requestDirectCallReceipt, requestAgentProjectCatalog, requestAgentActionsCatalog, requestDispatcherRead, requestHeldMessageCheck,
  supportsDurableDelivery, supportsGroupAgentCalls, supportsAgentWakeGrants, supportsHeldAgentMessages, postToMachine, agentArtifactsProxy,
  respondPermission,
} = agentCallClient;
export const {
  requestFileOperation, requestFileTree, requestFileRead, requestShellBusy,
} = fileCalls(requestSatelliteRaw);
export const {
  requestActionsCatalog, requestActionsAdmission, requestActionsHistory, submitActionsIntent, requestActionsOutcome, requestMarketplaceCatalog,
  requestMarketplaceSubmit, requestMarketplaceStatus, requestHelperSettings, requestHelperSettingsAdmission, submitHelperSettingsIntent,
  requestHelperSettingsOutcome, requestAppSettings, requestHostAvailability, patchHostAvailability,
} = appRequestCalls(requestSatelliteRaw);
export const {
  sendChatCommand, requestUpdateRecovery, requestRemoteAppUpdate, checkRemoteAppUpdate, answerRemoteGrantRequest, answerRemoteChatInteraction,
  answerRemoteHelperRequest, sendLifecycleCommand, requestRuntimeInfo, requestRuntimeSwitch, requestSessionResume, requestSessionList,
  requestMobileRead,
} = commandClient;

// What a person reviews before it changes on another computer. It changes only over the connection it was reviewed on.
export const reviewed = reviewedCalls({ capture: captureForReview, send: requestSatelliteRaw });
export const {
  requestGroupProjectRoles, requestGroupProjectSetRole, requestGroupBoard, reviewGroupBoard, submitGroupBoard, requestGroupBoardOutcome,
  requestGroupScopePreview, reviewGroupScopeApply, submitGroupScopeApply, requestGroupScopeApplyOutcome, requestGroupScopeApply, requestGroupDelete,
  reviewGroupDelete, submitGroupDelete, requestGroupDeleteOutcome, requestAgentHelperTemplate, admitAgentHelperTemplate, submitAgentHelperTemplate,
  requestAgentHelperTemplateOutcome, requestNotificationSettings, requestManagedLibrary, requestAgentAppDefaults, requestOtherAppPreferences,
  requestAgentInstructions, reviewAgentInstructions, submitAgentInstructions, requestAgentInstructionsOutcome, requestManagedTemplates,
  reviewManagedTemplates, submitManagedTemplates, requestManagedTemplatesOutcome, requestManagedSetup, reviewManagedSetup, submitManagedSetup,
  requestManagedSetupOutcome, requestManagedParts, reviewManagedParts, submitManagedParts, requestManagedPartsOutcome, requestManagedSkills,
  reviewManagedSkills, submitManagedSkills, requestManagedSkillsOutcome, requestManagedMcps, reviewManagedMcps, submitManagedMcps,
  requestManagedMcpsOutcome, requestAgentProviderSkillsInventory, requestAgentProviderSkills, reviewAgentProviderSkills, submitAgentProviderSkills,
  requestAgentProviderSkillsOutcome, requestAgentProviderMcp, reviewAgentProviderMcp, submitAgentProviderMcp, requestAgentProviderMcpOutcome,
  requestAgentPermissions, reviewAgentPermissions, submitAgentPermissions, requestAgentPermissionsOutcome, requestCheckpoint, reviewCheckpoint,
  submitCheckpoint, requestCheckpointOutcome, requestAgentIcon, reviewAgentIcon, submitAgentIcon, requestAgentIconOutcome, requestFolderSettings,
  reviewFolderSetting, submitFolderSetting, requestFolderSettingOutcome, requestAgentLaunchCatalog,
} = reviewed;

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

/** Existing phone commands, except answers which keep dedicated human UI paths. */
export const REMOTE_CHAT_COMMANDS = DESKTOP_REMOTE_COMMANDS;

/** Explicit peer report fetch only; local/cache status readers never call this. */
export async function requestAnnexPeerStatus(machine: string, debug = false): Promise<unknown> {
  const response = await requestSatelliteRaw(machine, { method: 'GET', path: `/api/v1/annex/status${debug ? '?debug=1' : ''}`, timeoutMs: 15_000, maxResponseBytes: 1024 * 1024 });
  if (response.status !== 200) throw new Error('annex_peer_status_refused');
  return JSON.parse(response.body.toString('utf8'));
}

/** The pinned connection a request to `machine` would use now, by the same route order as requestSatelliteRaw. */
function deliveryConnection(machine: string): string {
  const sat = satelliteFor(machine);
  const key = sat?.fingerprint ?? machine.toLowerCase();
  return JSON.stringify([
    controllerReadTrust(key) ?? null, sat ? remoteTerminals.connection(sat.id) : 0,
    directSatelliteReady(key) ? 'direct' : annexControl.getAcceptedLinkEpoch(key),
  ]);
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

const overAnnex = withTransport(requestSatelliteRaw);

/** File chips, previews, links and local image imports in a remote chat (#4668). */
export const remoteChatFiles = {
  stat: overAnnex(statRemoteChatPaths),
  preview: overAnnex(previewRemoteChatFile),
  link: overAnnex(resolveRemoteChatLink),
  importLocalImage: overAnnex(importRemoteChatImage),
};

/** Explicit chat CLI handshake retry for a durable agent on its paired host (#4668). */
export function retryRemoteAgentHandshake(machine: string, agentId: string) {
  return retryRemoteChatHandshake(requestSatelliteRaw, machine, agentId);
}

/** A remote headless run's transcript (#4668), from the host's run records. */
export const remoteRunTranscript = {
  full: overAnnex(readRemoteRunTranscript),
  info: overAnnex(readRemoteRunTranscriptInfo),
  page: overAnnex(readRemoteRunTranscriptPage),
  from: overAnnex(readRemoteRunTranscriptFrom),
};

/** Full read and partial write of a remote durable agent's saved record (#4667). */
export const remoteDurableConfig = {
  get: (machine: string, projectId: string, agentId: string, forLaunch = false) =>
    readRemoteDurableConfig(requestSatelliteRaw, machine, projectId, agentId, forLaunch),
  update: overAnnex(updateRemoteDurableConfig),
};

/** Parsed MCP server list, skill deletion, CLI config scopes, and project config breakdown over Annex (#4667, #4013). */
export const remoteAgentSettings = {
  readMcpConfig: overAnnex(readRemoteMcpServers),
  readCliConfigScopes: overAnnex(readRemoteCliConfigScopes),
  getProjectConfigBreakdown: overAnnex(readRemoteProjectConfigBreakdown),
};

/** Plugin agentConfig API remote operations over Annex (#4667 PR 3). */
export const remotePluginAgentConfig = {
  updatePluginAgentDefaults: overAnnex(updateRemotePluginAgentDefaults),
  setPluginManagedParts: overAnnex(setRemotePluginManagedParts),
  readPluginManagedParts: overAnnex(readRemotePluginManagedParts),
  writeSourceSkillContent: overAnnex(writeRemoteSourceSkill),
  deleteSourceSkill: overAnnex(deleteRemoteSourceSkill),
  writeSourceAgentTemplateContent: overAnnex(writeRemoteSourceAgentTemplate),
  deleteSourceAgentTemplate: overAnnex(deleteRemoteSourceAgentTemplate),
};

/**
 * A voice call request to a paired computer, over the same path as every other
 * paired-host request. PUT isn't a control-link method yet, so it isn't sent.
 */
export async function requestRemoteVoice(
  machine: string,
  input: { method: 'GET' | 'POST' | 'DELETE'; path: string; body?: string; headers?: Record<string, string>; timeoutMs: number; maxResponseBytes: number },
): Promise<{ status: number; body: Buffer }> {
  const response = await requestSatelliteRaw(machine, input);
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
  if (!peer || annexPeers.peerNeedsPairing(peer) || sat?.link.needsPairing) return 'unpaired';
  return sat?.state === 'connected' || reverseControllerReadReady(key) ? 'connected' : 'offline';
}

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

export const { requestGitOperation } = gitCalls(satelliteHttpsRequest, (machine, path, body) => operationClient.send(machine, path, body));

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

// What this computer's windows can read and change on another one, over the same plain request.
export const {
  requestSessionTranscript, requestSessionSummary, requestUpdateSessionName, requestCreateDurable, requestWorktreeStatus, requestAgentBackupInfo,
  requestRestoreFromBackup, requestAgentHelpers, requestAgentDeleteHelpersPreview, requestTurnOffOrchestration, requestAgentGrants,
  requestAgentGrantTools, requestSetAgentGrant, requestResetAgentGrants, requestUndoAgentGrantChange,
} = agentParityCalls(satelliteHttpsRequest);
export const {
  requestProjectClubhouseFiles, requestProjectWriteLaunchWrapper, requestProjectWriteMcpCatalog, requestProjectWriteDefaultMcps, requestProjectReset,
} = projectParityCalls(satelliteHttpsRequest);
export const {
  requestAppLoggingSettings, requestSaveAppLoggingSettings, requestAppLoggingNamespaces, requestAppTheme, requestSaveAppTheme,
  requestAppOrchestratorSettings, requestSaveAppOrchestratorSettings, requestSetAppOrchestratorHookServer, requestAppHeadlessSettings,
  requestSaveAppHeadlessSettings, requestAppDefaultAccess, requestSetAppDefaultAccess, requestAppUsageSummary, requestAppFeedbackStatus,
  requestConnectAppFeedback, requestDisconnectAppFeedback, requestReleaseHeldAppFeedback, requestClearHeldAppFeedback,
} = appParityCalls(satelliteHttpsRequest);
export const {
  requestAppTelemetryStatus, requestAppTelemetrySaveAzure, requestAppTelemetryClearAzure, requestAppTelemetrySaveOtlp, requestAppTelemetryClearOtlp,
} = telemetryParityCalls(satelliteHttpsRequest);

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

/** Main-owned capability for fixed scoped operations. Never expose its token through IPC or snapshots. */
export function captureAnnexStreamScope(host: string): { token: string; via: 'direct' | 'reverse'; current(): boolean; onRetired(listener: () => void): () => void } {
  const fingerprint = host.toLowerCase(), satellite = satelliteFor(fingerprint), stream = satellite?.stream;
  const token = stream && privateStreamScopes.get(stream);
  if (!satellite || !stream || !token || !satelliteStreamCurrent(satellite, stream) || !snapshotAdmissionCurrent(satellite)) throw new Error('annex_stream_scope_unavailable');
  const lease: SatelliteRequestLease = { fingerprint, via: stream.via, trust: controllerReadTrust(fingerprint), satellite,
    connectionEpoch: remoteTerminals.connection(satellite.id), linkEpoch: annexControl.getAcceptedLinkEpoch(fingerprint), controller: new AbortController() };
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
    return selectedHostRequest(requestSatelliteRaw, host, route, body, body !== undefined, {
      timeoutMs: 30_000, maxResponseBytes: 16 * 1024, okStatuses: [200],
      notFoundCode: 'terminal_drop_not_supported_or_outcome_unknown', refusedCode: 'terminal_drop_request_refused',
      errorCode: selectedHostErrorCode(/^terminal_drop_[a-z_]{1,80}$/), fatalErrorUtf8: true,
      fatalUtf8: true, invalidResponseCode: 'terminal_drop_invalid_response',
    }, { method, signal });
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
