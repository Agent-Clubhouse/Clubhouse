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
import { RECONNECT_BASE_MS, RECONNECT_MAX_MS, RECONNECT_JITTER } from './backoff-constants';
import type { VoiceBrokerHeartbeat } from '../../shared/voice-broker';
import type { DocumentScope, ReviewTransport } from './annex-reviewed-operations';
import { reviewedCalls } from './annex-reviewed-client';
import type { RemoteLaunchWrapperWriteResult } from '../../shared/remote-project-management';
import { OPERATION_REFUSAL_HEADER } from '../../shared/operation-receipt';
import { AnnexOperationClient } from './annex-operation-client';
import { DESKTOP_CLIENT_APPROVAL_FEATURES } from '../../shared/approval-features';
import { flushPeerObservations } from './annex-peer-store';
import { DESKTOP_REMOTE_COMMANDS } from '../../shared/desktop-mobile-commands';
import { SNAPSHOT_VERSIONS } from '../../shared/annex-snapshot-protocol';
import { ANNEX_CLIENT_HEADER, ANNEX_SERVER_HEADER, parseAnnexClientHeader, serializeAnnexClientHeader } from '../../shared/annex-client-info';
import { localAnnexClientInfo } from './annex-client-info';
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
import { refusedUpgradeCode } from './annex-wire';
import * as networkChannel from './annex-network-channel';
import * as annexControl from './annex-control';
import { annexLinkHealth, annexLinkId, annexTransport, type AnnexLiveLink } from './annex-link-status';
import { peerRoutes, selectRequestRoute } from './annex-routes';
import * as membership from './annex-network-membership';
import { formatAddress, parseTypedHost, reachCandidates, routeCollision, savedLoopbackRoutes, type ReachAddress, type RouteCollision } from './annex-reach';
import { WebSocket } from 'ws';
import * as annexIdentity from './annex-identity';
import * as annexTls from './annex-tls';
import * as annexPeers from './annex-peers';
import * as annexSettings from './annex-settings';
import { type RemoteBufferSnapshot } from './annex-remote-terminals';
import { appLog } from './log-service';
import { backoff } from './timing';
import { pairingCalls, type PairingClient } from './annex-pairing-client';
import { AnnexDiscovery, type DiscoveredService, type ServiceAddress } from './annex-discovery';

import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { IPC } from '../../shared/ipc-channels';
import { CONTROLLER_CHAT_PATH, CONTROLLER_CHAT_MAX_BYTES, type ControllerChatQuery, type ControllerChatPage, type ControllerChatSessions, type ControllerReadResult } from '../../shared/controller-chat';
import { parsePairingUrl } from './annex-pairing-url';
import { onDevicesChanged, onDevicePresenceChanged } from './annex-device-signal';
import { annexStatusChanged } from './annex-status-signal';
import { annexProblemText, classifyConnectionError, classifyRefusal, describeAnnexProblem } from '../../shared/annex-problems';
import { ATTR } from '../../shared/telemetry/attributes';
import { currentTraceparent, tel } from '../telemetry/facade';
import { connectAuthMode, connectStarted, resetConnectLoop, recordHeartbeatRtt, recordReconnectScheduled } from '../telemetry/annex-telemetry';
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
import type { AnnexPeer } from '../../shared/types';
import { savedPairingIncarnation } from './annex-pairing-incarnation';
import {
  confirmConnectivity, lastConfirmed, newSatellite, type SatelliteConnectionInternal, satelliteFor, satellites, type SatelliteSnapshot, satelliteUrl,
} from './annex-client-satellites';
import {
  abortSatelliteRequests, controllerReadCurrent, type ControllerReadLease, controllerReadObservations, controllerReads, controllerReadTrust,
  directSatelliteReady, getControllerReadObservation, pausedControllerReads, reachableMachines, reverseControllerReadReady,
  type SatelliteRequestLease, satelliteStreamCurrent, setControllerReadsRunning,
} from './annex-client-reach';
import {
  abortControllerReads, broadcastSatellitesChanged, captureConnection, captureDetailsRead, commandClient, haltSatellite, handleSatelliteMessage,
  type HostConnection, invalidateSnapshotAdmission, type JsonAnswer, markNeedsPairing, NEEDS_PAIRING_CODE, NEEDS_PAIRING_MESSAGE,
  needsPairingRefusalFor, type PairingRefusal, pinnedTlsOptionsFor, privateScopeRetireListeners, privateStreamScopes, publishChangePeers, readAnswer,
  reconcileSatelliteStreams, remoteTerminals, requestSatelliteRaw, retireSatelliteStream, satelliteHttpsRequest, satelliteJson,
  satelliteRequestCurrent, setState, snapshotAdmissionCurrent,
} from './annex-client-streams';

export {
  abortControllerReads, cacheRemotePtyData, getSatellite, getSatellites, onRemoteHelperRoutingRead, onSatelliteConnected, onSatelliteSnapshot,
  resizeRemoteBuffer, setRemoteVoiceFrameHandler,
} from './annex-client-streams';

export { isMachineConnected, lastConfirmedConnectivity, machineAlias, satelliteAddress, satelliteKeyFor } from './annex-client-satellites';
export type { SatelliteConnection, SatelliteSnapshot, SatelliteState } from './annex-client-satellites';
export { canReachMachine, getControllerReadObservation, onMachineReachable } from './annex-client-reach';
export type { ControllerReadObservation } from './annex-client-reach';

const reconnectBackoff = backoff(RECONNECT_BASE_MS, RECONNECT_MAX_MS, RECONNECT_JITTER);

let nextStatusConnection = 0;
const statusConnectedAt = new WeakMap<WebSocket, { connectedAt: string; epoch: number }>();

// Heartbeat constants
export const HEARTBEAT_INTERVAL_MS = 30_000;  // 30s ping
export const PONG_TIMEOUT_MS = 30_000;        // 30s pong timeout → dead (a pong can wait behind a snapshot on a slow link)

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

function broadcastDiscoveredChanged(): void {
  broadcastToAllWindows(IPC.ANNEX_CLIENT.DISCOVERED_CHANGED, getDiscoveredServices());
  annexStatusChanged();
}

const CERT_EXPIRED_MESSAGE = "That computer's certificate has expired. Pair again to connect.";
const CERT_NOT_YET_VALID_MESSAGE = "That computer's certificate isn't valid yet. Check the date and time on both computers, then retry.";
const certMismatchMessage = (alias: string) => `${alias} showed a different certificate. If it was reset, pair again.`;
/** TLS errors meaning the server showed a certificate other than the pinned one. */
const MISMATCH_CODES = ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID'];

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

// ---------------------------------------------------------------------------
// Connection management
// ---------------------------------------------------------------------------

async function connectToSatellite(sat: SatelliteConnectionInternal): Promise<void> {
  const attempt = sat.link.begin();
  sat.snapshotUnavailable = false;
  const peer = annexPeers.getPeer(sat.fingerprint);
  if (!peer || annexPeers.peerNeedsPairing(peer)) {
    markNeedsPairing(sat, OLD_PAIRING);
    return;
  }
  sat.link.allowTries();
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
    const wsUrl = satelliteUrl(sat, `/ws?client=desktop&streamScope=1&snapshotMin=${SNAPSHOT_VERSIONS.min}&snapshotMax=${SNAPSHOT_VERSIONS.max}&approvalFeatures=${DESKTOP_CLIENT_APPROVAL_FEATURES.join(',')}&iconRefs=1`, 'wss');

    appLog('core:annex-client', 'info', 'Connecting to satellite', {
      meta: { fingerprint: sat.fingerprint, host: sat.host, port: sat.mainPort },
    });

    // The pinned certificate is checked during the TLS handshake, before the upgrade request is written.
    const ws = new WebSocket(wsUrl, { ...tlsOptions, handshakeTimeout: 10_000, headers: { [ANNEX_CLIENT_HEADER]: serializeAnnexClientHeader(localAnnexClientInfo())! } });
    ws.on('upgrade', (response) => {
      if (sat.link.socket !== ws || !sat.link.isCurrent(attempt)) return;
      if (expectedPin && response.headers?.[ANNEX_SERVER_HEADER] !== undefined) annexPeers.recordClientInfo(sat.fingerprint, expectedPin, parseAnnexClientHeader(response.headers?.[ANNEX_SERVER_HEADER]));
    });

    sat.link.attach(ws);

    // The satellite answered the upgrade with an error. 401 needs_pairing / peer_not_paired is final.
    ws.on('unexpected-response', (req, res) => {
      if (sat.link.socket !== ws) return;
      sat.link.release('gone');
      void refusedUpgradeCode(res).then((code) => {
        try { req.destroy(); } catch { /* telemetry-exempt: closing a refused upgrade */ }
        try { ws.terminate(); } catch { /* telemetry-exempt: closing a refused upgrade */ }
        // Cleanup above belongs only to the refused socket. A later attempt (or
        // disconnect/stop) owns the record now, even when the record is reused.
        if (satellites.get(sat.fingerprint) !== sat || !sat.link.isCurrent(attempt)) return;
        const refusal = needsPairingRefusalFor(code);
        if (refusal) { markNeedsPairing(sat, refusal); return; }
        const status = res.statusCode ?? 0;
        setState(sat, 'disconnected', `Unexpected server response: ${status}`, { code: classifyRefusal(status, code), status });
        if (!sat.link.retryWaiting) scheduleReconnect(sat);
      });
    });

    ws.on('open', () => {
      if (sat.link.socket !== ws) return;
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
      networkChannel.connectTo(sat.fingerprint, sat.host, sat.mainPort, pinnedTlsOptionsFor(sat.fingerprint), { keep: true });
      // The control connection (#3613 P3), so it can send requests back over this route. Only to an
      // active desktop member, only while this machine serves; an older Clubhouse refuses it and nothing changes.
      annexControl.connectTo(sat.fingerprint, sat.host, sat.mainPort, pinnedTlsOptionsFor(sat.fingerprint), annexPeers.getPeer(sat.fingerprint)?.tlsCertificateFingerprint);
      confirmConnectivity(sat);
      startHeartbeat(sat);
    });

    ws.on('pong', () => {
      if (sat.link.socket !== ws) return;
      confirmConnectivity(sat);
      const roundTrip = sat.link.pong();
      if (roundTrip !== undefined) recordHeartbeatRtt(roundTrip);
    });

    // A socket that's been replaced can still report while it closes, and none of that is about the new one.
    ws.on('message', (data) => {
      if (sat.link.socket !== ws) return;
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
      if (sat.link.socket !== ws) return;
      if (code !== 1000 && code !== 1001) annexLinkHealth.record(sat.fingerprint, 'events', 'out', 'error', 'connection closed');
      sat.link.release('gone');
      // The satellite removed this pairing; reconnecting would only be refused.
      const refusal = needsPairingRefusalFor(reason?.toString());
      if (refusal) { markNeedsPairing(sat, refusal); return; }
      if (sat.state === 'connected') {
        setState(sat, 'disconnected', 'Connection closed');
        if (!sat.link.retryWaiting) scheduleReconnect(sat);
      }
    });

    ws.on('error', (err) => {
      if (sat.link.socket !== ws) return;
      annexLinkHealth.record(sat.fingerprint, 'events', 'out', statusConnectedAt.has(ws) ? 'error' : classifyConnectionError(err) === 'timeout' ? 'handshake-timeout' : 'error', err);
      if (haltForTlsError(sat, err)) return;
      const errorText = (err && typeof err === 'object' && 'message' in err) ? String((err as Error).message) : String(err);

      // Downgrade to 'warn' after 3 consecutive reconnect attempts to reduce log noise
      const level = sat.reconnectAttempt >= 3 ? 'warn' : 'error';
      appLog('core:annex-client', level, 'WebSocket error', {
        meta: { code: classifyConnectionError(err), attempt: sat.reconnectAttempt },
      });
      sat.link.release('gone');
      const ownListener = classifyConnectionError(err) === 'cert-mismatch' && hitsOwnListener(sat);
      setState(sat, 'disconnected', errorText, ownListener ? { code: 'own-listener', port: sat.mainPort } : { code: classifyConnectionError(err) });
      if (!sat.link.retryWaiting) scheduleReconnect(sat);
    });
  };

  try {
    attemptConnection();
  } catch (err) {
    setState(sat, 'disconnected', err instanceof Error ? err.message : 'Connection failed');
    scheduleReconnect(sat);
  }
}

function startHeartbeat(sat: SatelliteConnectionInternal): void {
  sat.link.startHeartbeat(HEARTBEAT_INTERVAL_MS, PONG_TIMEOUT_MS, (why) => {
    if (why === 'no-pong') {
      appLog('core:annex-client', 'warn', 'Heartbeat pong timeout — closing connection', {
        meta: { fingerprint: sat.fingerprint },
        telemetry: { event: 'clubhouse.annex.heartbeat_timeout' },
      });
    }
    sat.link.release('terminate');
    setState(sat, 'disconnected', why === 'no-pong' ? 'Heartbeat timeout' : 'Heartbeat ping failed', { code: 'stopped-answering' });
    scheduleReconnect(sat);
  });
}

/** Explicit connection actions start a fresh retry and telemetry loop. */
function resetReconnect(sat: SatelliteConnectionInternal): void {
  sat.link.cancelRetry();
  sat.reconnectAttempt = 0;
  resetConnectLoop(sat.fingerprint);
}

function scheduleReconnect(sat: SatelliteConnectionInternal): void {
  sat.link.cancelRetry();
  // Refused, or a certificate or clock problem: retrying the same way can't help.
  if (sat.link.halt) return;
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
    delay = Math.round(reconnectBackoff(sat.reconnectAttempt));
    sat.reconnectAttempt++;
  }
  recordReconnectScheduled(sat.reconnectAttempt, delay);
  appLog('core:annex-client', 'info', `Scheduling reconnect in ${delay}ms (attempt ${sat.reconnectAttempt})`, {
    meta: { fingerprint: sat.fingerprint, alias: sat.alias },
  });

  sat.link.retryAfter(delay, () => {
    if (sat.state === 'disconnected') {
      annexLinkHealth.record(sat.fingerprint, 'events', 'out', 'reconnect');
      useCandidate(sat, candidatesFor(sat));
      connectToSatellite(sat);
    }
  });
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
  abortSatelliteRequests(sat.fingerprint);
  retireSatelliteStream(sat);
  abortControllerReads(sat.fingerprint);
  appLog('core:annex-client', 'info', 'Disconnecting satellite', {
    meta: { fingerprint: sat.fingerprint, alias: sat.alias, previousState: sat.state },
  });
  annexControl.closeFor(sat.fingerprint, 'out');
  sat.link.stop('close');
  setState(sat, 'disconnected');
}

// ---------------------------------------------------------------------------
// Bonjour discovery
// ---------------------------------------------------------------------------

const discovery = new AnnexDiscovery({ paired: pairedComputerAnnounced, changed: broadcastDiscoveredChanged });

/** A paired computer was announced on the network: connect to it, or note where it is now. */
function pairedComputerAnnounced(peer: AnnexPeer, { host, mainPort, pairingPort }: ServiceAddress): void {
  const { fingerprint } = peer;
  const known = satellites.get(fingerprint);
  if (known) {
    // An announced address is only a hint. It never moves a live connection; a
    // disconnected satellite tries it, and the pinned certificate decides.
    const live = known.state === 'connected' || known.state === 'connecting';
    const hostChanged = host !== known.host || mainPort !== known.mainPort;
    if (host && mainPort && (known.discovered?.host !== host || known.discovered?.port !== mainPort)) {
      known.discovered = { host, port: mainPort };
      known.discoveredTried = false;
      annexControl.refreshConnections();
    }
    if (hostChanged && !live) {
      known.host = host;
      known.mainPort = mainPort;
      known.pairingPort = pairingPort;
      known.candidateIndex = 0; // the announced address is the first candidate
      known.candidateSource = 'discovered';
      known.discoveredTried = true;
    }
    // After a certificate mismatch, a newly announced address gets one more try, through the same pin.
    const { halt } = known.link;
    // A satellite waiting to be found (Retry before discovery saw it) connects now too.
    const waiting = known.state === 'disconnected' || known.state === 'discovering';
    // Repeated announcements of the same endpoint must honor its pending backoff.
    if (waiting && (!known.link.retryWaiting || hostChanged) && (!halt || (halt === 'mismatch' && hostChanged)) && known.host && known.mainPort) {
      connectToSatellite(known);
    }
    return;
  }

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
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Physical event sockets only; reverse streams belong to the control link. */
export function getLiveStatusLinks(includeAddresses = false): AnnexLiveLink[] {
  return [...satellites.values()].flatMap((sat): AnnexLiveLink[] => {
    const status = sat.link.socket && statusConnectedAt.get(sat.link.socket);
    if (!sat.link.socket || sat.link.socket.readyState !== WebSocket.OPEN || !status) return [];
    return [{ id: `${annexLinkId(sat.fingerprint, 'events', 'out')}:${status.epoch}`, healthId: annexLinkId(sat.fingerprint, 'events', 'out'), peerId: sat.fingerprint,
      ...(includeAddresses && { endpoint: { host: sat.host, port: sat.mainPort } }),
      channel: 'events' as const, direction: 'out' as const, transport: annexTransport(sat.host), connectedAt: status.connectedAt,
      controlReady: false, negotiatedFeatures: [], reverseSubscriptionActive: false, duplex: false }];
  });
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
  if (annexPeers.peerNeedsPairing(peer) || peer.networkPending || sat?.link.halt === 'pairing' || !peer.tlsCertificatePem || !peer.tlsCertificateFingerprint) {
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
  if (current.link.halt === 'mismatch') { current.link.allowTries(); current.mismatches = 0; current.ownListenerHits = 0; }
  if ((current.state === 'disconnected' || current.state === 'discovering') && !current.link.needsPairing) {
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

export function getDiscoveredServices(): DiscoveredService[] {
  return discovery.list();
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

export function scan(): void {
  // Clear discovered services on rescan so stale entries are dropped
  discovery.clear();
  broadcastDiscoveredChanged();
  discovery.stop();
  discovery.start();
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
