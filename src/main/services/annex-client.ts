/**
 * Annex V2 Client: this computer's connections to paired ones (#862)
 *
 * Manages per-satellite state machines and mTLS WebSocket connections. Stores
 * snapshots per satellite and forwards events to the renderer via IPC.
 */
import { selectedHostRequest, selectedHostErrorCode } from './annex-selected-host-request';
import { withTransport } from './annex-parity-call';
import { agentParityCalls } from './annex-agent-parity-client';
import { projectParityCalls } from './annex-project-parity-client';
import { appParityCalls } from './annex-app-parity-client';
import { telemetryParityCalls } from './annex-telemetry-parity-client';
import { boardCalls } from './annex-board-client';
import { gitCalls } from './annex-git-client';
import { appRequestCalls } from './annex-app-requests-client';
import { fileCalls } from './annex-files-client';
import { agentCalls } from './annex-agent-call-client';
import { answerIf, answerOfStatus, detailsAnswer, detailsParams } from './annex-details-answer';
import type { VoiceBrokerHeartbeat } from '../../shared/voice-broker';
import type { DocumentScope, ReviewTransport } from './annex-reviewed-operations';
import { reviewedCalls } from './annex-reviewed-client';
import type { RemoteLaunchWrapperWriteResult } from '../../shared/remote-project-management';
import { OPERATION_REFUSAL_HEADER } from '../../shared/operation-receipt';
import { AnnexOperationClient } from './annex-operation-client';
import { flushPeerObservations } from './annex-peer-store';
import { DESKTOP_REMOTE_COMMANDS } from '../../shared/desktop-mobile-commands';
import { readRemoteChatMedia, uploadRemoteChatFile, uploadRemoteChatImage } from './annex-chat-images';
import { importRemoteChatImage, previewRemoteChatFile, resolveRemoteChatLink, retryRemoteChatHandshake, statRemoteChatPaths } from './annex-chat-files';
import { readRemoteRunTranscript, readRemoteRunTranscriptFrom, readRemoteRunTranscriptInfo, readRemoteRunTranscriptPage } from './annex-run-transcript-client';
import { readRemoteDurableConfig, updateRemoteDurableConfig } from './annex-durable-config-client';
import { readRemoteCliConfigScopes } from './annex-agent-reads-client';
import { readRemoteMcpServers, readRemoteProjectConfigBreakdown } from './annex-agent-config-parity-client';
import {
  deleteRemoteSourceAgentTemplate, deleteRemoteSourceSkill, readRemotePluginManagedParts, setRemotePluginManagedParts,
  updateRemotePluginAgentDefaults, writeRemoteSourceAgentTemplate, writeRemoteSourceSkill,
} from './annex-plugin-agent-config-client';
import { isSelectedDispatcherDetails, isSelectedDispatcherPage, isSelectedDispatcherPageQuery, type SelectedDispatcherDetails, type SelectedDispatcherPageQuery } from '../../shared/selected-dispatcher-details';
import { isRemoteDetailsQuery, type RemoteDetailsQuery } from '../../shared/remote-details-query';
import { REMOTE_DETAILS_MAX_BYTES, type RemoteAgentDetails } from '../../shared/remote-agent-details';
import { isRemoteAgentChanges, isRemoteChangesQuery, REMOTE_CHANGES_MAX_BYTES, type RemoteAgentChanges } from '../../shared/remote-agent-changes';
import { randomBytes } from 'crypto';
import { requestOnce } from './annex-request';
import * as networkChannel from './annex-network-channel';
import * as annexControl from './annex-control';
import { annexLinkHealth } from './annex-link-status';
import { peerRoutes, selectRequestRoute } from './annex-routes';
import * as membership from './annex-network-membership';
import { routeCollision, savedLoopbackRoutes } from './annex-reach';
import { WebSocket } from 'ws';
import * as annexIdentity from './annex-identity';
import * as annexTls from './annex-tls';
import * as annexPeers from './annex-peers';
import * as annexSettings from './annex-settings';
import { type RemoteBufferSnapshot } from './annex-remote-terminals';
import { appLog } from './log-service';
import { pairingCalls, type PairingClient } from './annex-pairing-client';

import { CONTROLLER_CHAT_PATH, CONTROLLER_CHAT_MAX_BYTES, type ControllerChatQuery, type ControllerChatPage, type ControllerChatSessions, type ControllerReadResult } from '../../shared/controller-chat';
import { parsePairingUrl } from './annex-pairing-url';
import { onDevicesChanged, onDevicePresenceChanged } from './annex-device-signal';
import { ATTR } from '../../shared/telemetry/attributes';
import { currentTraceparent, tel } from '../telemetry/facade';
import { RemoteRelationshipClient } from './remote-relationships-client';
import { HandoffPolicyClient } from './remote-handoff-policy-client';
import type { HandoffPolicyChange, HandoffPolicyIntent } from '../../shared/remote-handoff-policy';
import type { RelationshipAction, RelationshipAdmission, RelationshipSelection } from '../../shared/remote-relationships';
import { HANDOFF_ARTIFACT_LIMITS, HANDOFF_ARTIFACT_ROUTES } from '../../shared/handoff-artifacts';
import { HandoffArtifactError } from './handoff-artifact-errors';
import { TerminalDropClient, type LocalTerminalDropIntent } from './terminal-file-drop-client';
import type { LocalTerminalDropOperation, TerminalDropManifest } from '../../shared/terminal-file-drop';
import { RemoteFileWatchClient, readWatchResponse } from './remote-file-watch-client';
import type { RemoteFileWatchUpdate } from '../../shared/remote-file-watch';
import { pickFields } from '../../shared/records';
import { savedPairingIncarnation } from './annex-pairing-incarnation';
import { lastConfirmed, newSatellite, type SatelliteConnectionInternal, satelliteFor, satellites, type SatelliteSnapshot } from './annex-client-satellites';
import {
  abortSatelliteRequests, controllerReadCurrent, type ControllerReadLease, controllerReadObservations, controllerReads, controllerReadTrust,
  directSatelliteReady, getControllerReadObservation, pausedControllerReads, reachableMachines, reverseControllerReadReady,
  type SatelliteRequestLease, satelliteStreamCurrent, setControllerReadsRunning,
} from './annex-client-reach';
import {
  abortControllerReads, broadcastSatellitesChanged, captureConnection, captureDetailsRead, commandClient, handleSatelliteMessage, type HostConnection,
  invalidateSnapshotAdmission, type JsonAnswer, pinnedTlsOptionsFor, privateScopeRetireListeners, privateStreamScopes, publishChangePeers, readAnswer,
  reconcileSatelliteStreams, remoteTerminals, requestSatelliteRaw, retireSatelliteStream, satelliteHttpsRequest, satelliteJson,
  satelliteRequestCurrent, setState, snapshotAdmissionCurrent,
} from './annex-client-streams';
import {
  broadcastDiscoveredChanged, candidatesFor, connect, connectToSatellite, disconnectSatellite, discovery, ownListenerPorts, resetReconnect,
  restorePairedSatellites, scan, useCandidate,
} from './annex-client-connect';

export {
  HEARTBEAT_INTERVAL_MS, PONG_TIMEOUT_MS, connect, getDiscoveredServices, getLiveStatusLinks, scan, setOwnListenerPortsProvider,
} from './annex-client-connect';
export { ROUTE_CHECK_TIMEOUT_MS, setSatelliteHost } from './annex-client-address';
export type { SetHostResult } from './annex-client-address';

export {
  abortControllerReads, cacheRemotePtyData, getSatellite, getSatellites, onRemoteHelperRoutingRead, onSatelliteConnected, onSatelliteSnapshot,
  resizeRemoteBuffer, setRemoteVoiceFrameHandler,
} from './annex-client-streams';

export { isMachineConnected, lastConfirmedConnectivity, machineAlias, satelliteAddress, satelliteKeyFor } from './annex-client-satellites';
export type { SatelliteConnection, SatelliteSnapshot, SatelliteState } from './annex-client-satellites';
export { canReachMachine, getControllerReadObservation, onMachineReachable } from './annex-client-reach';
export type { ControllerReadObservation } from './annex-client-reach';

/** The satellite is forgotten: drop what is kept for it. */
function forgetKept(satelliteId: string): void {
  remoteTerminals.forget(satelliteId);
  agentCallClient.forgetDeliverySupport(satelliteId);
  lastConfirmed.delete(satelliteId.toLowerCase());
}

/** `forgetKept` for every satellite. */
function forgetAllKept(): void {
  remoteTerminals.forgetAll();
  agentCallClient.forgetDeliverySupport();
  lastConfirmed.clear();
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
  // Every member is told of a network member's removal (#3061); each decides whether it takes it.
  membership.noteLocalRemoval(fingerprint);
  const sat = satellites.get(fingerprint);
  if (sat) {
    disconnectSatellite(sat);
    satellites.delete(fingerprint);
  }
  forgetKept(fingerprint);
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
    sat.link.allowTries();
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
const agentCallClient = agentCalls({ send: requestSatelliteRaw, sendJson: satelliteJson, connectionOf: deliveryConnection });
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
export { RemoteAppUpdateRefusal } from './annex-command-client';
export const {
  sendChatCommand, requestUpdateRecovery, requestRemoteAppUpdate, checkRemoteAppUpdate, answerRemoteGrantRequest, answerRemoteChatInteraction,
  answerRemoteHelperRequest, sendLifecycleCommand, requestRuntimeInfo, requestRuntimeSwitch, requestSessionResume, requestSessionList,
  requestMobileRead,
} = commandClient;

// What a person reviews before it changes on another computer. It changes only over the connection it was reviewed on.
const reviewed = reviewedCalls({ capture: captureForReview, send: requestSatelliteRaw });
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
  commandClient.rememberEpoch(fingerprint, res.body);
  return res.body;
}

const chatAnswer = <T>(res: JsonAnswer): ControllerReadResult<T> => (
  answerOfStatus(res) ?? answerIf((body): body is T => !!body && typeof body === 'object')(res.body)
);

/** Desktop controller reads use pinned TLS, but never the mobile command endpoint. */
async function directControllerChatRead<T>(sat: SatelliteConnectionInternal, path: string): Promise<ControllerReadResult<T>> {
  try {
    return chatAnswer(await satelliteJson(sat.fingerprint, 'GET', path, undefined, { maxResponseBytes: CONTROLLER_CHAT_MAX_BYTES }));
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
    return chatAnswer(readAnswer(sat, res));
  } catch {
    // telemetry-exempt: a bounded state, never remote error text.
    return { status: controllerReadCurrent(lease) ? 'error' : 'offline' };
  } finally { controllerReads.delete(lease); }
}

/** A read whose answer counts only on the connection it was asked on. Older hosts have no route; never fall back to local files or a write. */
async function checkedRead<T>({ sat, current }: HostConnection, path: () => string, maxResponseBytes: number, accept: (body: unknown) => ControllerReadResult<T>,
  options: { missing?: readonly number[]; denied?: () => void } = {}): Promise<ControllerReadResult<T>> {
  try {
    const res = await satelliteJson(sat.fingerprint, 'GET', path(), undefined, { maxResponseBytes });
    if (!current()) return { status: 'offline' };
    const settled = answerOfStatus(res, options.missing);
    if (settled?.status === 'forbidden') options.denied?.();
    return settled ?? accept(res.body);
  } catch {
    // telemetry-exempt: a bounded display status; remote errors are never shown verbatim.
    return { status: current() ? 'error' : 'offline' };
  }
}

const agentRead = async <T>(machine: string, agentId: string, resource: string, maxResponseBytes: number, accept: (body: unknown) => body is T): Promise<ControllerReadResult<T>> => {
  const connection = captureConnection(machine);
  return connection ? checkedRead(connection, () => `/api/v1/agents/${encodeURIComponent(agentId)}/${resource}`, maxResponseBytes, answerIf(accept)) : { status: 'offline' };
};

export async function requestAgentChanges(machine: string, agentId: string, query: unknown): Promise<ControllerReadResult<RemoteAgentChanges>> {
  if (!isRemoteChangesQuery(query)) return { status: 'error' };
  const params = new URLSearchParams({ scope: query.scope, ...(query.offset !== undefined && { offset: String(query.offset) }), ...(query.fileKey && { fileKey: query.fileKey }) });
  return agentRead(machine, agentId, `changes?${params}`, REMOTE_CHANGES_MAX_BYTES, (body) => isRemoteAgentChanges(body, agentId, query));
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
  const connection = captureConnection(machine);
  if (!connection) return { status: 'offline' };
  const { sat } = connection;
  const peer = annexPeers.getPeer(sat.fingerprint);
  if (!peer?.tlsCertificateFingerprint || peer.networkPending || !annexPeers.controlledFromHere(peer)) return { status: 'forbidden' };
  const receipt = sat.snapshotReceipt;
  const params = page && new URLSearchParams(Object.entries(page).map(([key, value]) => [key, String(value)]));
  return checkedRead({ sat, current: () => connection.current() && sat.snapshotReceipt === receipt }, () => `/api/v1/dispatcher/details${params ? `?${params}` : ''}`, REMOTE_DETAILS_MAX_BYTES,
    answerIf((body): body is SelectedDispatcherDetails => (page ? isSelectedDispatcherPage(body, page) && body.agentId === expected : isSelectedDispatcherDetails(body))),
    // An older host rejects any role query; its role pages are unavailable, not an error.
    { missing: page ? [409, 400] : [409], denied: () => invalidateSnapshotAdmission(sat, receipt) });
}

/** Same pinned paired-desktop read, with a bounded allowlisted Details response. */
export async function requestAgentDetails(machine: string, agentId: string, query?: RemoteDetailsQuery): Promise<ControllerReadResult<RemoteAgentDetails>> {
  // Capture the page identity once, before transport awaits, and validate that frozen copy; no caller object can retarget the response.
  let page: Readonly<RemoteDetailsQuery> | undefined;
  try { page = query === undefined ? undefined : Object.freeze({ ...query }); }
  catch { return { status: 'error' }; /* telemetry-exempt: an unreadable caller query is invalid, never partially used. */ }
  if (page !== undefined && !isRemoteDetailsQuery(page)) return { status: 'error' };
  const connection = captureConnection(machine);
  if (!connection) return { status: 'offline' };
  const { sat } = connection;
  // A late denial may revoke only the receipt it was read under, never one minted by a newer snapshot.
  const receipt = sat.snapshotReceipt;
  return checkedRead(connection, () => `/api/v1/agents/${encodeURIComponent(agentId)}/details${page ? `?${detailsParams(page)}` : ''}`, REMOTE_DETAILS_MAX_BYTES,
    detailsAnswer(agentId, page), { missing: page ? [400] : [], denied: () => invalidateSnapshotAdmission(sat, receipt) });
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

export const { requestGitOperation } = gitCalls(satelliteHttpsRequest, (machine, path, body) => operationClient.send(machine, path, body));

// ---------------------------------------------------------------------------
// Durable agents
// ---------------------------------------------------------------------------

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
export type { RemoteLaunchWrapperWriteResult };

/** A computer was just paired and saved. */
function connectPaired(paired: Parameters<PairingClient['connectPaired']>[0]): void {
  const { fingerprint } = paired;
  discovery.drop(fingerprint);
  const previous = satellites.get(fingerprint);
  if (previous) disconnectSatellite(previous);
  // Paired again (perhaps with a new certificate): nothing from the old pairing carries over.
  networkChannel.closeFor(fingerprint);
  annexControl.closeFor(fingerprint, 'both', true);

  const sat: SatelliteConnectionInternal = {
    ...newSatellite(paired, 'disconnected'), ...pickFields(paired, ['host', 'mainPort', 'pairingPort']),
  };
  satellites.set(fingerprint, sat);
  broadcastSatellitesChanged();
  connectToSatellite(sat);
}

const pairing = pairingCalls({
  discovered: discovery.get,
  known: (fingerprint) => satellites.get(fingerprint),
  connectPaired,
});
export const { probeService, pairWithService, pairWithLink, pairWithEndpoint } = pairing;

/**
 * Forget all satellites: disconnect all, remove all peers, clear all state.
 * Used for purging all client-side annex config.
 */
export function forgetAllSatellites(): void {
  appLog('core:annex-client', 'info', 'Forgetting all satellites');
  for (const sat of satellites.values()) disconnectSatellite(sat);
  forgetAllKept();
  satellites.clear();
  reachableMachines.clear();
  networkChannel.closeAll('out');
  annexControl.closeAll('out');
  // Only our satellites: devices that control this machine are managed in Annex settings.
  for (const peer of annexPeers.listPeers()) {
    if (peer.role === 'controller') continue;
    // Every member is told of a network member's removal (#3061); each decides whether it takes it.
    membership.noteLocalRemoval(peer.fingerprint);
    annexPeers.removePeer(peer.fingerprint);
  }
  pairing.forgetProbed();
  discovery.clear();
  broadcastSatellitesChanged();
  broadcastDiscoveredChanged();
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
    if (sat.link.needsPairing) continue;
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
        && !annexPeers.peerNeedsPairing(peer) && !satellites.get(peer.fingerprint)?.link.halt).flatMap((peer) => {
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
  setControllerReadsRunning(true);
  stopControllerReadWatch ??= onDevicePresenceChanged(() => {
    for (const key of controllerReadObservations.keys()) getControllerReadObservation(key);
    for (const lease of controllerReads) if (!controllerReadCurrent(lease)) lease.controller.abort();
    reconcileSatelliteStreams();
    publishChangePeers();
  });
  startControlConnections();
  discovery.start();
  restorePairedSatellites();
  reconcileSatelliteStreams();
}

export function stopClient(): void {
  setControllerReadsRunning(false);
  // Instructions admissions belong to an original live document/transport, never a restarted client.
  reviewed.retireDocuments();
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
  forgetAllKept();
  satellites.clear();
  reachableMachines.clear();
  discovery.clear();
  networkChannel.closeAll('out');
  annexControl.closeAll('out');
  discovery.stop();
  flushPeerObservations();
}

/** Test helper: the settle-once reader pairing and discovery use. */
export const _requestOnceForTesting = requestOnce;
export { bracketHost, DIRECT_RESPONSE_CAP_FACTOR, DIRECT_RESPONSE_FLOOR_BYTES_PER_SECOND, directResponseCapMs } from './annex-request';

/** For testing only: register a connected satellite without a socket. */
export function _addConnectedSatelliteForTesting(fingerprint: string, snapshot: SatelliteSnapshot | null = null): void {
  satellites.set(fingerprint, {
    ...newSatellite({ fingerprint, alias: fingerprint, icon: '', color: '' }, 'connected'),
    host: '127.0.0.1', mainPort: 1, pairingPort: 1, snapshot,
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
