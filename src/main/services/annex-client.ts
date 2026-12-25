/**
 * Annex V2 Client: this computer's connections to paired ones (#862)
 *
 * What the rest of the app uses. This file starts and stops the client, and forgets or
 * adds a computer. The annex-client-… files beside it do the connecting and the asking.
 */
import type { RemoteLaunchWrapperWriteResult } from '../../shared/remote-project-management';
import { flushPeerObservations } from './annex-peer-store';
import { requestOnce } from './annex-request';
import * as networkChannel from './annex-network-channel';
import * as annexControl from './annex-control';
import { annexLinkHealth } from './annex-link-status';
import { peerRoutes } from './annex-routes';
import * as membership from './annex-network-membership';
import { routeCollision, savedLoopbackRoutes } from './annex-reach';
import * as annexIdentity from './annex-identity';
import * as annexPeers from './annex-peers';
import * as annexSettings from './annex-settings';
import { appLog } from './log-service';
import { pairingCalls, type PairingClient } from './annex-pairing-client';

import { onDevicesChanged, onDevicePresenceChanged } from './annex-device-signal';
import { pickFields } from '../../shared/records';
import { lastConfirmed, newSatellite, type SatelliteConnectionInternal, satellites, type SatelliteSnapshot } from './annex-client-satellites';
import {
  abortSatelliteRequests, controllerReadCurrent, controllerReadObservations, controllerReads, getControllerReadObservation, pausedControllerReads,
  reachableMachines, setControllerReadsRunning,
} from './annex-client-reach';
import {
  abortControllerReads, broadcastSatellitesChanged, handleSatelliteMessage, pinnedTlsOptionsFor, publishChangePeers, reconcileSatelliteStreams,
  remoteTerminals, retireSatelliteStream, setState,
} from './annex-client-streams';
import {
  broadcastDiscoveredChanged, candidatesFor, connect, connectToSatellite, disconnectSatellite, discovery, ownListenerPorts, resetReconnect,
  restorePairedSatellites, scan, useCandidate,
} from './annex-client-connect';
import { agentCallClient, reviewed } from './annex-client-calls';

export * from './annex-client-reads';
export * from './annex-client-calls';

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

export { RemoteAppUpdateRefusal } from './annex-command-client';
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

