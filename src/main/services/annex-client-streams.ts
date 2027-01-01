/** What a paired computer sends, and requests to it: its snapshot, events, icons and terminals, the state its connection is in, and the one way a request goes out. These call each other, so they stay together. */
import { randomUUID } from 'crypto';
import type * as http from 'http';
import * as tls from 'tls';
import { WebSocket } from 'ws';
import { ANNEX_CLIENT_HEADER, ANNEX_SERVER_HEADER, parseAnnexClientHeader, serializeAnnexClientHeader } from '../../shared/annex-client-info';
import { type AnnexProblemCode, annexProblemText, classifyConnectionError, describeAnnexProblem } from '../../shared/annex-problems';
import { ANNEX_BUFFER_HEADERS, windowsPtyForHost } from '../../shared/annex-pty';
import { acceptsSnapshotVersion, readSnapshotErrorFrameCode, SNAPSHOT_VERSIONS, snapshotVersionProblem } from '../../shared/annex-snapshot-protocol';
import { ANNEX_STREAM_SCOPE_FRAME, isAnnexStreamScope } from '../../shared/annex-stream-scope';
import { UPDATE_RECOVERY_PATH } from '../../shared/annex-update-recovery';
import { APPROVAL_FEATURES_HEADER, DESKTOP_CLIENT_APPROVAL_FEATURES } from '../../shared/approval-features';
import { BULLETIN_CHANGED_EVENT, GROUP_CHANGE_EVENTS_FEATURE, readChangedGroupIds, ROSTER_CHANGED_EVENT } from '../../shared/group-change-events';
import { ANNEX_FRAME_MAX_BYTES, ICON_SERVED_MAX_BYTES } from '../../shared/icon-limits';
import { IMPORT_CHANGE_EVENTS_FEATURE, PROJECT_IMPORTS_CHANGED_EVENT } from '../../shared/import-change-events';
import { IPC } from '../../shared/ipc-channels';
import { pickFields } from '../../shared/records';
import { connectErrorFor, connectFailed, connectSucceeded, disconnectReasonFor, recordDisconnect } from '../telemetry/annex-telemetry';
import { currentTraceparent } from '../telemetry/facade';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { listenerSet } from '../util/listener-set';
import { localAnnexClientInfo } from './annex-client-info';
import {
  abortSatelliteRequests, canRequestSatellite, controllerReadObservations, controllerReads, controllerReadsRunning, controllerReadTrust,
  directSatelliteReady, getControllerReadObservation, leaseRetirement, noteReachability, retireControllerReadRevision, reverseControllerReadReady,
  type SatelliteRequestLease, satelliteRequests, satelliteStreamCurrent, updateRecoveryDirectReady,
} from './annex-client-reach';
import {
  lastConfirmed, newSatellite, type SatelliteConnection, type SatelliteConnectionInternal, satelliteFor, satellites, type SatelliteSnapshot,
  type SatelliteState, type SatelliteStream,
} from './annex-client-satellites';
import { commandCalls } from './annex-command-client';
import * as annexControl from './annex-control';
import { devicesChanged } from './annex-device-signal';
import * as annexIdentity from './annex-identity';
import * as networkChannel from './annex-network-channel';
import * as annexPeers from './annex-peers';
import { RemoteTerminals, type SatelliteBuffer } from './annex-remote-terminals';
import { requestOverRoute } from './annex-request';
import { selectRequestRoute } from './annex-routes';
import type { LinkHalt } from './annex-satellite-link';
import { type CanvasStateEvent, StreamCanvases } from './annex-stream-canvases';
import * as annexTls from './annex-tls';
import { hostRosterChanged, markRosterChanged } from './group-change-signal';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { parseRemoteAgentState, publishRemoteAgentEvent, REMOTE_AGENT_OBSERVATION_VERSION } from './remote-agent-event-feed';
import { applyFetchedIcons, carryRemoteIcons, fetchLeftOutIcons, type IconFetchResult, type IconKind, iconVersionOf, newRemoteIconState } from './remote-icon-fetch';
import { receiveRemoteReorder, retireRemoteReorders } from './remote-reorder-commands';
import { receiveRemoteShellReply, retireRemoteShellRequests } from './remote-shell-commands';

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
    retireControllerReadRevision(key);
  }
  reconcileSatelliteStreams();
}

export const privateStreamScopes = new WeakMap<SatelliteStream, string>();
export const privateScopeRetireListeners = new WeakMap<SatelliteStream, Set<() => void>>();
function retirePrivateScope(stream: SatelliteStream) {
  privateStreamScopes.delete(stream);
  const listeners = privateScopeRetireListeners.get(stream); privateScopeRetireListeners.delete(stream);
  for (const listener of listeners ?? []) { try { listener(); } catch { /* telemetry-exempt: a retired recipient cannot retain other private subscriptions. */ } }
}

let reconcilingStreams = false;

export function satelliteRequestCurrent(lease: SatelliteRequestLease): boolean {
  if (lease.controller.signal.aborted || lease.trust !== controllerReadTrust(lease.fingerprint)) return false;
  if (lease.via === 'reverse') return reverseControllerReadReady(lease.fingerprint)
    && lease.linkEpoch === annexControl.getAcceptedLinkEpoch(lease.fingerprint);
  if (!lease.satellite) return false;
  return satelliteFor(lease.fingerprint) === lease.satellite
    && (lease.updateRecovery ? updateRecoveryDirectReady(lease.satellite) && lease.satellite.host === lease.updateRecovery.host && lease.satellite.mainPort === lease.updateRecovery.port : lease.satellite?.state === 'connected')
    && remoteTerminals.connection(lease.satellite.id) === lease.connectionEpoch;
}

export function retireSatelliteStream(sat: SatelliteConnectionInternal): void {
  retireRemoteShellRequests(sat.id);
  retireRemoteReorders(sat.id);
  const stream = sat.stream;
  sat.stream = undefined;
  if (!stream) return;
  retirePrivateScope(stream);
  sat.iconState = carryRemoteIcons(sat.iconState);
  sat.snapshotReceipt = undefined;
  publishRemoteAgentEvent(sat.fingerprint, 'connection');
  if (stream.via === 'reverse') {
    stream.subscription?.close();
    remoteTerminals.dropScreens(sat.id);
  }
  remoteTerminals.disconnected(sat.id);
  commandClient.forgetEpoch(sat.fingerprint);
}

function directSatelliteStream(sat: SatelliteConnectionInternal): SatelliteStream | undefined {
  if (sat.state !== 'connected') return undefined;
  if (sat.stream?.via !== 'direct' || sat.stream.ws !== sat.link.socket) {
    retireSatelliteStream(sat);
    sat.stream = { via: 'direct', ws: sat.link.socket, snapshotAccepted: false };
  }
  return sat.stream;
}

export function reconcileSatelliteStreams(): void {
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

/** An icon body past this is refused: the satellite serves at most ICON_SERVED_MAX_BYTES. */
const REMOTE_ICON_MAX_BYTES = ICON_SERVED_MAX_BYTES * 2;

/** Terminals on other computers, cached here so views restore at once. */
export const remoteTerminals = new RemoteTerminals({
  canReach: (satelliteId) => satellites.has(satelliteId) && canRequestSatellite(satelliteId),
  fetchBuffer: (satelliteId, agentId) => fetchSatelliteBuffer(satellites.get(satelliteId)!, agentId),
  // xterm's `windowsPty` hint for a satellite's PTYs, from its snapshot (#2352).
  windowsPty: (satelliteId) => windowsPtyForHost(satellites.get(satelliteId)?.snapshot?.ptyHost),
});

export const cacheRemotePtyData = remoteTerminals.feed;
export const resizeRemoteBuffer = remoteTerminals.resize;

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
  for (const { id } of ended) if (typeof id === 'string') remoteTerminals.end(satelliteId, id);
}

/** Host answers to a shell reattach or close that mean the shell no longer exists for us. */
const SHELL_GONE_CODES: ReadonlySet<unknown> = new Set(['session_not_found', 'session_exited', 'session_expired']);

function headerInt(res: Pick<http.IncomingMessage, 'headers'>, name: string): number | undefined {
  const raw = res.headers[name];
  const value = typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * An icon through the satellite's authenticated icon route, as a data URL, with the version its
 * answer names. The satellite sends its current image whichever version is asked for. It goes by the client's
 * one request (#4406), which takes the stream's route: direct while connected, else the control link.
 */
function fetchSatelliteIcon(sat: SatelliteConnectionInternal, stream: SatelliteStream | undefined, kind: IconKind, id: string, version?: string): Promise<IconFetchResult> {
  if (!stream || !satelliteStreamCurrent(sat, stream)) return Promise.resolve({ status: 'failed' });
  return requestSatelliteRaw(sat.fingerprint, {
    method: 'GET', path: `/api/v1/icons/${kind}/${encodeURIComponent(id)}${version === undefined ? '' : `?v=${encodeURIComponent(version)}`}`,
    timeoutMs: 10_000, maxResponseBytes: REMOTE_ICON_MAX_BYTES,
  }).then((response): IconFetchResult => {
    if (response.status === 404) return { status: 'missing' };
    const type = String(response.headers['content-type'] ?? '');
    if (response.status !== 200 || !type.startsWith('image/')) return { status: 'failed' };
    return { status: 'ok', dataUrl: `data:${type};base64,${response.body.toString('base64')}`, version: iconVersionOf(response.headers.etag) };
  }).catch((error): IconFetchResult => {
    appLog('core:annex-client', 'warn', 'Icon request failed', { meta: { fingerprint: sat.fingerprint, via: stream.via, error: String(error) } });
    return { status: 'failed' };
  });
}

/** Fetch the icons this satellite's snapshot names and doesn't carry, and show them when they arrive. */
function fetchSatelliteLeftOutIcons(sat: SatelliteConnectionInternal): void {
  const stream = sat.stream ?? directSatelliteStream(sat);
  const state = (sat.iconState ??= newRemoteIconState());
  void fetchLeftOutIcons(
    state,
    () => (stream && satelliteStreamCurrent(sat, stream) ? sat.snapshot : null),
    (kind, id, version) => fetchSatelliteIcon(sat, stream, kind, id, version),
    () => {
      if (!stream || !satelliteStreamCurrent(sat, stream) || !sat.snapshot) return;
      applyFetchedIcons(state, sat.snapshot);
      broadcastSatellitesChanged();
      broadcastSatelliteEvent(sat.id, 'snapshot', sat.snapshot);
    },
  );
}

/** The agent's terminal buffer, by the client's one request (#4406): direct while connected, else the control link. */
function fetchSatelliteBuffer(sat: SatelliteConnectionInternal, agentId: string): Promise<SatelliteBuffer | null> {
  return requestSatelliteRaw(sat.fingerprint, {
    // The host sends at most a frame's worth (annex-frame-limits' readBoundedPtyBuffer), so more is refused here.
    // The limit also sets the cap: 8 MiB at the floor rate, about 128 s, rather than 20 × 5 s.
    method: 'GET', path: `/api/v1/agents/${encodeURIComponent(agentId)}/buffer`, timeoutMs: 5000, maxResponseBytes: ANNEX_FRAME_MAX_BYTES,
  }).then((response): SatelliteBuffer | null => {
    if (response.status === 503) return { data: '', unavailable: true };
    if (response.status !== 200) return null;
    const cols = headerInt(response, ANNEX_BUFFER_HEADERS.cols), rows = headerInt(response, ANNEX_BUFFER_HEADERS.rows);
    return { data: response.body.toString('utf8'), seq: headerInt(response, ANNEX_BUFFER_HEADERS.seq),
      ...(cols && rows && { cols, rows }),
    };
  }).catch((error): null => {
    appLog('core:annex-client', 'warn', 'Agent buffer request failed', { meta: { satelliteId: sat.id, fingerprint: sat.fingerprint, agentId, error: String(error) } });
    return null;
  });
}

export function broadcastSatellitesChanged(): void {
  const connections = getSatellites();
  const groupsCaughtUp = noteChangePeers('groupChangeEvents', connections);
  const importsCaughtUp = noteChangePeers('importChangeEvents', connections);
  noteRosterConnections(connections);
  broadcastToAllWindows(IPC.ANNEX_CLIENT.SATELLITES_CHANGED, connections);
  // Its events begin here, so anything before them was missed: whatever is open from it reads again.
  for (const id of groupsCaughtUp) {
    hostRosterChanged(id, null);
    broadcastSatelliteEvent(id, BULLETIN_CHANGED_EVENT, { projectIds: null });
  }
  for (const id of importsCaughtUp) broadcastSatelliteEvent(id, PROJECT_IMPORTS_CHANGED_EVENT, {});
  devicesChanged();
}

/** Satellites last published as telling this computer of changes, by the flag that says of which. */
const changePeers = { groupChangeEvents: new Set<string>(), importChangeEvents: new Set<string>() };
type ChangeEventsFlag = keyof typeof changePeers;

/** Remembers which do now, and returns those that just began to. */
function noteChangePeers(flag: ChangeEventsFlag, connections: readonly SatelliteConnection[]): string[] {
  const known = changePeers[flag];
  const now = connections.filter((sat) => sat[flag]).map((sat) => sat.id);
  const began = now.filter((id) => !known.has(id));
  known.clear();
  for (const id of now) known.add(id);
  return began;
}

/** The control connection agrees and closes on its own, apart from the state windows were last told. */
export function publishChangePeers(): void {
  const connections = getSatellites();
  const moved = (flag: ChangeEventsFlag) => {
    const now = connections.filter((sat) => sat[flag]);
    return now.length !== changePeers[flag].size || now.some((sat) => !changePeers[flag].has(sat.id));
  };
  if (moved('groupChangeEvents') || moved('importChangeEvents')) broadcastSatellitesChanged();
}

let rosterConnections = '';

/** A roster shows which linked computers could be checked, and their names. A new snapshot is membership's to notice. */
function noteRosterConnections(connections: readonly SatelliteConnection[]): void {
  const seen = JSON.stringify(connections.map((sat) => [sat.id, sat.state, sat.alias, !!sat.snapshotUnavailable]));
  if (seen === rosterConnections) return;
  rosterConnections = seen;
  markRosterChanged(null);
}

function broadcastSatelliteEvent(satelliteId: string, type: string, payload: unknown): void {
  receiveRemoteShellReply(satelliteId, type, payload);
  receiveRemoteReorder(satelliteId, type, payload);
  broadcastToAllWindows(
    IPC.ANNEX_CLIENT.SATELLITE_EVENT,
    { satelliteId, type, payload },
  );
}

export function snapshotAdmissionCurrent(sat: SatelliteConnectionInternal): boolean {
  const stream = sat.stream;
  return !!stream && stream.snapshotAccepted && satelliteStreamCurrent(sat, stream)
    && (stream.via === 'reverse' || sat.link.socket?.readyState === WebSocket.OPEN)
    && !sat.link.needsPairing && !sat.snapshotUnavailable
    && !!sat.snapshot && acceptsSnapshotVersion(sat.snapshot.protocolVersion, sat.snapshot.snapshotVersions) && !sat.snapshot.sessionPaused;
}

function toPublicConnection(s: SatelliteConnectionInternal): SatelliteConnection {
  const alias = annexPeers.peekPeerAlias(s.fingerprint) || s.alias;
  const liveStream = s.stream && s.stream.snapshotAccepted && satelliteStreamCurrent(s, s.stream);
  const state = liveStream ? 'connected' : s.state;
  return {
    ...pickFields(s, ['id', 'icon', 'color', 'fingerprint', 'host', 'mainPort', 'pairingPort', 'snapshot', 'lastError']),
    alias,
    state,
    connectionGeneration: remoteTerminals.connection(s.id),
    ...(s.snapshotReceipt && snapshotAdmissionCurrent(s) && { snapshotReceipt: s.snapshotReceipt }),
    ...(s.snapshot && s.snapshotAt !== undefined && { snapshotAt: s.snapshotAt }),
    ...(s.snapshotUnavailable && { snapshotUnavailable: true }),
    ...(s.link.needsPairing && { needsPairing: true }),
    ...(state === 'connected' && annexControl.peerAgreedFeature(s.fingerprint, GROUP_CHANGE_EVENTS_FEATURE) && { groupChangeEvents: true }),
    ...(state === 'connected' && annexControl.peerAgreedFeature(s.fingerprint, IMPORT_CHANGE_EVENTS_FEATURE) && { importChangeEvents: true }),
    ...(s.problem && s.lastError && { problem: describeAnnexProblem(s.problem.code, alias, { ...s.problem, host: s.host }) }),
  };
}

/**
 * Moves a satellite to `state`. `error` is the raw reason, kept for logs and
 * telemetry; what the person sees is the problem it's classified as (or
 * `problem`, when the caller already knows), saying what happened and what to do.
 */
export function setState(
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
    else remoteTerminals.disconnected(sat.id);
    commandClient.forgetEpoch(sat.fingerprint);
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
  publishRemoteAgentEvent(sat.fingerprint, 'connection');
  broadcastSatellitesChanged();
  if (prev !== 'connected' && state === 'connected') connectedListeners.emitToCurrent(sat.fingerprint.toLowerCase());
  noteReachability();
}

const connectedListeners = listenerSet<[machine: string]>();

/** Told each time a connection to a machine opens, with its lowercased fingerprint (#3064). */
export const onSatelliteConnected = connectedListeners.on;

const snapshotListeners = listenerSet<[machine: string]>();

/** Told each time a machine's snapshot arrives (each connect, and after changes), with its lowercased fingerprint. */
export const onSatelliteSnapshot = snapshotListeners.on;

const remoteHelperRoutingListeners = listenerSet<[machine: string, providers: Record<string, unknown>]>();

/**
 * Told opportunistically when an existing remote helper-routing read returns
 * provider quota views (#4764). Never starts a probe or extra network call.
 */
export const onRemoteHelperRoutingRead = remoteHelperRoutingListeners.on;

/**
 * TLS options for every connection to a paired satellite: the WebSocket, the
 * buffer fetch and each REST call. The satellite must show the certificate
 * stored when it was paired, checked during the handshake, so nothing (not even
 * the request line) reaches anything else. A peer with no usable pin gets
 * options no handshake can satisfy.
 */
export function pinnedTlsOptionsFor(fingerprint: string): tls.ConnectionOptions {
  const peer = annexPeers.getPeer(fingerprint);
  if (peer && !annexPeers.peerNeedsPairing(peer)) {
    try {
      return annexTls.createPinnedTlsClientOptions(annexIdentity.getOrCreateIdentity(), {
        certPem: peer.tlsCertificatePem!,
        fingerprint: peer.tlsCertificateFingerprint!,
      });
    } catch (err) { // telemetry-exempt: logged, and the peer then fails closed as needing pairing
      logFailure('core:annex-client', 'Stored satellite certificate is unusable', err, { fingerprint });
    }
  }
  return {
    ca: [],
    rejectUnauthorized: true,
    checkServerIdentity: () => Object.assign(new Error(NEEDS_PAIRING_MESSAGE), { code: NEEDS_PAIRING_CODE }),
  };
}

export const NEEDS_PAIRING_CODE = 'ERR_ANNEX_NEEDS_PAIRING';
export const NEEDS_PAIRING_MESSAGE = 'This pairing is from an older version of Clubhouse. Pair again to connect.';
const PEER_NOT_PAIRED_MESSAGE = 'This computer is no longer paired there. Pair again to connect.';

/**
 * Stops automatic reconnects. `pairing` and `mismatch` show the satellite as needing
 * pairing again; `clock` only waits for the person to retry.
 */
export function haltSatellite(sat: SatelliteConnectionInternal, kind: LinkHalt, message: string, problem: AnnexProblemCode): void {
  sat.link.haltFor(kind);
  abortSatelliteRequests(sat.fingerprint);
  retireSatelliteStream(sat);
  abortControllerReads(sat.fingerprint);
  sat.link.stop('terminate');
  if (kind !== 'clock') networkChannel.closeFor(sat.fingerprint, 'out');
  annexControl.closeFor(sat.fingerprint, 'out');
  appLog('core:annex-client', 'warn', `Stopped reconnecting to ${sat.alias}: ${message}`, { meta: { fingerprint: sat.fingerprint } });
  setState(sat, 'disconnected', message, { code: problem });
}

export function markNeedsPairing(sat: SatelliteConnectionInternal, refusal: PairingRefusal): void {
  haltSatellite(sat, 'pairing', refusal.message, refusal.problem);
}

export interface PairingRefusal { message: string; problem: AnnexProblemCode }

/** The refusal codes that mean pairing again is the only way back. */
export function needsPairingRefusalFor(code: unknown): PairingRefusal | null {
  if (code === 'needs_pairing') return { message: NEEDS_PAIRING_MESSAGE, problem: 'old-pairing' };
  if (code === 'peer_not_paired') return { message: PEER_NOT_PAIRED_MESSAGE, problem: 'removed-there' };
  return null;
}

/** A REST answer of 401 needs_pairing or peer_not_paired means what it does on the WebSocket. */
function noteRestRefusal(sat: SatelliteConnectionInternal, status: number | undefined, text: string): void {
  if (status !== 401) return;
  let code: unknown;
  try { code = (JSON.parse(text) as { error?: unknown }).error; } catch { /* telemetry-exempt: not JSON, so not a pairing refusal */ }
  const refusal = needsPairingRefusalFor(code);
  if (refusal) markNeedsPairing(sat, refusal);
}

/** A replacement stream starts its own sequence, including after host restart. */
const streamsWithSnapshot = new WeakSet<SatelliteStream>();

/** Revoke admission before closing: synchronous close callbacks must see no live stream. */
function rejectSnapshotVersion(sat: SatelliteConnectionInternal, stream: SatelliteStream, remote: unknown): void {
  retireSatelliteStream(sat);
  setState(sat, 'disconnected', 'Incompatible Annex version', { code: snapshotVersionProblem(remote) });
  if (stream.via === 'direct' && sat.link.socket === stream.ws) sat.link.release('terminate');
}

export function handleSatelliteMessage(sat: SatelliteConnectionInternal, msg: Record<string, unknown>): void {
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
        // A new stream: what the one before it would have told may have been missed.
        if (!streamsWithSnapshot.has(stream)) for (const known of Object.values(changePeers)) known.delete(sat.id);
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
          streamCanvases.get(stream)?.complete();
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
          logFailure('core:annex', 'Could not save the network connection directory', error);
        });
        broadcastSatellitesChanged();
        broadcastSatelliteEvent(sat.id, 'snapshot', incoming);
        publishRemoteAgentEvent(sat.fingerprint, 'snapshot');
        snapshotListeners.emitToCurrent(sat.fingerprint.toLowerCase());
        if (omitted && satelliteStreamCurrent(sat, stream)) void canvasesOf(sat, stream).fetchLeftOut();
        fetchSatelliteLeftOutIcons(sat);
      }
      break;
    }

    case ROSTER_CHANGED_EVENT: {
      // The copies here are main's: it asks the host again, then tells the windows.
      const ids = readChangedGroupIds(msg.payload);
      if (ids !== undefined) hostRosterChanged(sat.fingerprint, ids);
      break;
    }

    case 'session:paused': {
      stream.snapshotAccepted = false; // Only a newly accepted snapshot can resume observation/read admission.
      sat.snapshotReceipt = undefined;
      publishRemoteAgentEvent(sat.fingerprint, 'connection');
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
        remoteTerminals.cancelReattach(sat.id, shellError.sessionId);
      }
      if ((shellError?.op === 'pty:reattach-shell' || shellError?.op === 'pty:close')
        && typeof shellError.sessionId === 'string' && SHELL_GONE_CODES.has(shellError.message)) {
        remoteTerminals.end(sat.id, shellError.sessionId);
      }
      if (readSnapshotErrorFrameCode(msg.payload) === 'snapshot_failed') {
        sat.snapshotUnavailable = true;
        sat.snapshotReceipt = undefined;
        publishRemoteAgentEvent(sat.fingerprint, 'connection');
        connectFailed(sat.fingerprint, 'unknown');
        broadcastSatellitesChanged();
      }
      broadcastSatelliteEvent(sat.id, type, msg.payload);
      break;
    }

    case 'pty:reattach-shell:ack': {
      const shell = msg.payload as { sessionId?: unknown; buffer?: unknown; outputSeq?: unknown; cols?: unknown; rows?: unknown };
      if (typeof shell.sessionId === 'string' && typeof shell.buffer === 'string') {
        remoteTerminals.finishReattach(sat.id, shell.sessionId, {
          data: shell.buffer,
          ...(typeof shell.outputSeq === 'number' && { seq: shell.outputSeq }),
          ...(typeof shell.cols === 'number' && typeof shell.rows === 'number' && { cols: shell.cols, rows: shell.rows }),
        });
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
      if (typeof id === 'string') remoteTerminals.end(sat.id, id);
      break;
    }

    case 'agent:observation': {
      const snapshot = sat.snapshot, observation = snapshot?.agentObservation;
      // Only a new accepted snapshot on this exact authorized stream grants observation.
      if (snapshotAdmissionCurrent(sat) && snapshot && observation?.version === REMOTE_AGENT_OBSERVATION_VERSION) {
        // Initial snapshots already include state sampled after their legacy
        // held-frame cursor. Do not replay an older observation over that baseline.
        const seq = msg.seq, baseline = observation.lastSeq;
        if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0
          || typeof baseline !== 'number' || !Number.isSafeInteger(baseline) || baseline < 0 || seq <= baseline) break;
        const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload as Record<string, unknown> : null;
        const agentId = payload?.agentId, state = parseRemoteAgentState(payload?.state);
        if (typeof agentId === 'string' && state) {
          let known = false;
          const agents = Object.fromEntries(Object.entries(snapshot.agents ?? {}).map(([project, rows]) => [project, Array.isArray(rows) ? rows.map(row => {
            if (!row || typeof row !== 'object' || (row as { id?: unknown }).id !== agentId) return row;
            known = true;
            return { ...row, status: state.running ? 'running' : 'sleeping' };
          }) : rows]));
          // Retain the latest accepted state for a later observer and for fallback
          // after malformed coverage, without admitting a new catalog identity.
          if (known) sat.snapshot = { ...snapshot, agents,
            lastSeq: Math.max(snapshot.lastSeq, seq),
            agentObservation: {
              version: REMOTE_AGENT_OBSERVATION_VERSION,
              lastSeq: seq,
              states: { ...observation.states, [agentId]: state },
            },
          };
        }
        publishRemoteAgentEvent(sat.fingerprint, 'agent:observation', msg.payload);
      }
      break;
    }

    case 'hook:event':
    case 'agent:status':
    case 'agent:woken':
    case 'agent:completed':
    case 'permission:request':
      broadcastSatelliteEvent(sat.id, type, msg.payload);
      publishRemoteAgentEvent(sat.fingerprint, type, msg.payload);
      break;

    case 'canvas:state':
      if (canvasesOf(sat, stream).changed(msg.payload as CanvasStateEvent)) broadcastSatelliteEvent(sat.id, type, msg.payload);
      break;

    default:
      // Everything else, known or not, only goes on to the windows.
      broadcastSatelliteEvent(sat.id, type, msg.payload);
      break;
  }
}

const streamCanvases = new WeakMap<SatelliteStream, StreamCanvases>();

/** The canvases that come separately over one connection. */
function canvasesOf(sat: SatelliteConnectionInternal, stream: SatelliteStream): StreamCanvases {
  let canvases = streamCanvases.get(stream);
  if (!canvases) {
    canvases = new StreamCanvases({
      get snapshot() { return sat.snapshot; },
      set snapshot(next) { sat.snapshot = next; },
      current: () => satelliteStreamCurrent(sat, stream),
      fetch: async (projectId) => {
        const path = projectId === undefined ? '/api/v1/mobile/canvas' : `/api/v1/mobile/canvas/${encodeURIComponent(projectId)}`;
        return (await satelliteHttpsRequest(sat.fingerprint, 'GET', path) as { state: unknown }).state;
      },
      show: () => {
        broadcastSatellitesChanged();
        broadcastSatelliteEvent(sat.id, 'snapshot', sat.snapshot);
      },
    });
    streamCanvases.set(stream, canvases);
  }
  return canvases;
}

export function getSatellites(): SatelliteConnection[] {
  return Array.from(satellites.values()).map(toPublicConnection);
}

export function getSatellite(fingerprint: string): SatelliteConnection | null {
  const sat = satellites.get(fingerprint);
  return sat ? toPublicConnection(sat) : null;
}

// Commands to it, and the reads whose answer counts only on the connection it was asked on.
export const commandClient = commandCalls({
  send: requestSatelliteRaw, sendJson: satelliteJson,
  captureConnection: (machine) => {
    const connection = captureConnection(machine);
    return connection && { machine: connection.sat.fingerprint, current: connection.current };
  },
  // An observer that fails never breaks the read.
  helperRoutingRead: (machine, providers) => remoteHelperRoutingListeners.emitToCurrent((satelliteFor(machine)?.fingerprint ?? machine).toLowerCase(), providers),
});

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

function fixedUpdateRecoveryRequest(input: SatelliteRequest): boolean {
  if (input.method === 'GET') return input.path === UPDATE_RECOVERY_PATH && input.body === undefined;
  if (input.method !== 'POST' || input.path !== '/api/v1/mobile/commands' || typeof input.body !== 'string') return false;
  try {
    const command = JSON.parse(input.body ?? 'null');
    return !!command && ['app.update.check', 'app.update.request', 'grant.answer'].includes(command.type);
  } catch { return false; /* telemetry-exempt: a body that is not JSON is not a fixed recovery request */ }
}

export async function requestSatelliteRaw(fingerprint: string, input: SatelliteRequest): Promise<SatelliteResponse> {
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
    connectionEpoch: sat ? remoteTerminals.connection(sat.id) : 0, controller: new AbortController(),
  };
  const signal = input.signal ? AbortSignal.any([input.signal, lease.controller.signal]) : lease.controller.signal;
  const requestId = randomUUID();
  satelliteRequests.add(lease);
  try {
    const response = await requestOverRoute(
      route.via === 'direct' ? { via: 'direct', host: route.route.host, port: route.route.port, tlsOptions: pinnedTlsOptionsFor(key) } : { via: 'reverse', fingerprint: key },
      input,
      {
        signal, requestId,
        // The client retired this request's lease (its route or authority went), and the caller didn't cancel it.
        retirement: () => (!input.signal?.aborted && lease.controller.signal.aborted ? leaseRetirement(lease) : null),
        clientHeaders: () => ({ [ANNEX_CLIENT_HEADER]: serializeAnnexClientHeader(localAnnexClientInfo())! }),
      },
    );
    if (signal.aborted || !satelliteRequestCurrent(lease)) {
      const retired = new annexControl.ControlRequestError(
        input.signal?.aborted ? 'cancelled' : leaseRetirement(lease), !['GET', 'HEAD'].includes(input.method), requestId,
      );
      throw route.via === 'reverse' ? retired : Object.assign(retired, { message: 'Annex request aborted.' });
    }
    if (response.headers?.[ANNEX_SERVER_HEADER] !== undefined && lease.trust === controllerReadTrust(key)) {
      const pin = annexPeers.getPeer(key)?.tlsCertificateFingerprint;
      if (pin) annexPeers.recordClientInfo(key, pin, parseAnnexClientHeader(response.headers?.[ANNEX_SERVER_HEADER]));
    }
    if (sat && response.status === 401) noteRestRefusal(sat, response.status, response.body.toString('utf8'));
    return response;
  } finally { satelliteRequests.delete(lease); }
}

export async function satelliteHttpsRequest(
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

export interface JsonAnswer { status: number; body: unknown; retryAfterMs?: number }

/** An answer's status, its body (as text when it isn't JSON), and how long a busy host asks to be left alone. */
export function readAnswer(sat: SatelliteConnectionInternal | undefined, response: SatelliteResponse): JsonAnswer {
  const text = response.body.toString('utf8');
  if (sat) noteRestRefusal(sat, response.status, text);
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* telemetry-exempt: the status still says what happened. */ }
  const retryAfter = response.status === 429 ? response.headers['retry-after'] : undefined;
  const header = Array.isArray(retryAfter) ? retryAfter[0] : retryAfter;
  const delay = header === undefined ? NaN : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return { status: response.status, body, ...(Number.isFinite(delay) && { retryAfterMs: Math.min(2 ** 31 - 1, Math.max(250, delay)) }) };
}

/** A JSON request over the pinned connection, answering its status and body whatever the status. */
export async function satelliteJson(fingerprint: string, method: 'GET' | 'POST', urlPath: string, body?: Record<string, unknown>, options?: { signal?: AbortSignal; maxResponseBytes?: number }): Promise<JsonAnswer> {
  const response = await requestSatelliteRaw(fingerprint, {
    method, path: urlPath, timeoutMs: 30_000, ...options,
    ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(body.type === 'grant.answer' && { [APPROVAL_FEATURES_HEADER]: DESKTOP_CLIENT_APPROVAL_FEATURES.join(',') }) } }),
  });
  return readAnswer(satelliteFor(fingerprint), response);
}

export function captureDetailsRead(sat: SatelliteConnectionInternal): (() => boolean) | undefined {
  const fingerprint = sat.fingerprint;
  const via = directSatelliteReady(fingerprint) ? 'direct' : reverseControllerReadReady(fingerprint) ? 'reverse' : undefined;
  if (!via) return undefined;
  const epoch = remoteTerminals.connection(sat.id), stream = sat.stream, ws = sat.link.socket;
  const trust = controllerReadTrust(fingerprint), peer = annexPeers.getPeer(fingerprint);
  const role = peer?.role, kind = peer?.kind, pending = peer?.networkPending;
  const observation = via === 'reverse' ? getControllerReadObservation(fingerprint) : undefined;
  const linkEpoch = via === 'reverse' ? annexControl.getAcceptedLinkEpoch(fingerprint) : undefined;
  return () => {
    const now = annexPeers.getPeer(fingerprint);
    if (satelliteFor(fingerprint) !== sat || sat.stream !== stream || sat.link.socket !== ws || sat.link.needsPairing
      || remoteTerminals.connection(sat.id) !== epoch || controllerReadTrust(fingerprint) !== trust
      || now?.role !== role || now?.kind !== kind || now?.networkPending !== pending) return false;
    if (via === 'direct') return sat.state === 'connected';
    const current = getControllerReadObservation(fingerprint);
    return sat.state !== 'connected' && current.ready && current.revision === observation?.revision
      && annexControl.getAcceptedLinkEpoch(fingerprint) === linkEpoch;
  };
}

export interface HostConnection { sat: SatelliteConnectionInternal; current: () => boolean }

/** A computer's connection now, and whether it is still that one. */
export function captureConnection(machine: string): HostConnection | null {
  const sat = satelliteFor(machine), current = sat && captureDetailsRead(sat);
  return sat && current?.() ? { sat, current } : null;
}

/** Metadata denial revokes only the positive admission it was read under; legacy retained snapshot data stays untouched. */
export function invalidateSnapshotAdmission(sat: SatelliteConnectionInternal, admitted: string | undefined): void {
  if (!sat.snapshotReceipt || sat.snapshotReceipt !== admitted) return;
  sat.snapshotReceipt = undefined;
  publishRemoteAgentEvent(sat.fingerprint, 'connection');
  broadcastSatellitesChanged();
}

/** Where voice.* frames from a paired computer go (annex-voice-remote). Nothing else sees them. */
let remoteVoiceFrameHandler: ((machine: string, type: string, payload: unknown) => void) | null = null;
export function setRemoteVoiceFrameHandler(handler: ((machine: string, type: string, payload: unknown) => void) | null): void {
  remoteVoiceFrameHandler = handler;
}
