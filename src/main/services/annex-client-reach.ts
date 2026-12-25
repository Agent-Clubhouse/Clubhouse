/** Whether a request can go to a paired computer now, and which requests end when that changes: over this computer's own connection, or the control link the other one opened. */
import { WebSocket } from 'ws';
import { listenerSet } from '../util/listener-set';
import { type SatelliteConnectionInternal, satelliteFor, satellites, type SatelliteStream } from './annex-client-satellites';
import * as annexControl from './annex-control';
import * as annexPeers from './annex-peers';
import * as annexSettings from './annex-settings';

export let controllerReadsRunning = false;
export const pausedControllerReads = new Set<string>();
export interface ControllerReadLease {
  fingerprint: string;
  trust: string | undefined;
  revision: number;
  controller: AbortController;
}
export const controllerReads = new Set<ControllerReadLease>();
export interface ControllerReadObservation {
  ready: boolean;
  revision: number;
}
export const controllerReadObservations = new Map<string, { identity: string; revision: number }>();
let nextControllerReadRevision = 0;

/** The client started, or stopped. */
export function setControllerReadsRunning(running: boolean): void {
  controllerReadsRunning = running;
}

export function controllerReadTrust(fingerprint: string): string | undefined {
  const peer = annexPeers.getPeer(fingerprint);
  return peer ? JSON.stringify([annexPeers.trustOf(peer), peer.kind]) : undefined;
}

export function reverseControllerReadReady(fingerprint: string): boolean {
  const settings = annexSettings.getSettings();
  const peer = annexPeers.getPeer(fingerprint);
  const sat = satelliteFor(fingerprint);
  return controllerReadsRunning && settings.enableClient && annexSettings.networkEnabled(settings)
    && !pausedControllerReads.has(fingerprint) && !sat?.link.halt
    && peer?.role === 'member' && peer.kind === 'desktop' && !peer.networkPending
    && !!peer.tlsCertificateFingerprint && !annexPeers.peerNeedsPairing(peer)
    && annexControl.getLinkReadiness(fingerprint).acceptedHere;
}

export function controllerReadCurrent(lease: ControllerReadLease): boolean {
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

/** What was read under the revision `getControllerReadObservation` just gave for `key` no longer counts. */
export function retireControllerReadRevision(key: string): void {
  controllerReadObservations.get(key)!.revision = ++nextControllerReadRevision;
}

export interface SatelliteRequestLease {
  updateRecovery?: { host: string; port: number };
  fingerprint: string;
  via: 'direct' | 'reverse';
  trust: string | undefined;
  linkEpoch: number;
  satellite: SatelliteConnectionInternal | undefined;
  connectionEpoch: number;
  controller: AbortController;
}
export const satelliteRequests = new Set<SatelliteRequestLease>();

export function directSatelliteReady(fingerprint: string): boolean {
  return satelliteFor(fingerprint)?.state === 'connected';
}

export function canRequestSatellite(fingerprint: string): boolean {
  return directSatelliteReady(fingerprint) || reverseControllerReadReady(fingerprint);
}

/**
 * Why a request's lease was retired (#3613): its peer's trust changed (removed,
 * re-pinned, re-paired, role or pending state) is a revocation; anything else,
 * such as the route or link going, is the transport.
 */
export function leaseRetirement(lease: SatelliteRequestLease): 'authorization_revoked' | 'transport_unavailable' {
  return lease.trust !== controllerReadTrust(lease.fingerprint) ? 'authorization_revoked' : 'transport_unavailable';
}

export function abortSatelliteRequests(fingerprint?: string, reverseOnly = false): void {
  for (const lease of satelliteRequests) {
    if ((!fingerprint || lease.fingerprint === fingerprint.toLowerCase()) && (!reverseOnly || lease.via === 'reverse')) lease.controller.abort();
  }
}

export function satelliteStreamCurrent(sat: SatelliteConnectionInternal, stream: SatelliteStream): boolean {
  if (satellites.get(sat.fingerprint) !== sat || sat.stream !== stream) return false;
  if (stream.via === 'direct') return sat.state === 'connected' && sat.link.socket === stream.ws;
  return sat.state !== 'connected' && sat.link.socket?.readyState !== WebSocket.OPEN
    && reverseControllerReadReady(sat.fingerprint) && controllerReadTrust(sat.fingerprint) === stream.trust
    && annexControl.getAcceptedLinkEpoch(sat.fingerprint) === stream.linkEpoch;
}

const reachableListeners = listenerSet<[machine: string]>();
interface ReachablePeriod {
  /** Routes up now. */
  direct: boolean;
  reverse: boolean;
  /** Routes that were up at some point since the machine last became reachable. */
  seenDirect: boolean;
  seenReverse: boolean;
}
export const reachableMachines = new Map<string, ReachablePeriod>();

/**
 * Tells listeners when requests to a machine become possible (#3613), and when
 * a route that dropped while the other route kept the machine reachable opens
 * again. A send the dropped route aborted is then re-driven, as a direct
 * reconnect did before. A second route opening for the first time in a
 * reachable period tells no one: the first already did, and a peer that is
 * still starting must not be caught up with twice.
 */
export function noteReachability(): void {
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
  for (const machine of changed) reachableListeners.emitToCurrent(machine);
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
export const onMachineReachable = reachableListeners.on;

export function updateRecoveryDirectReady(sat: SatelliteConnectionInternal | undefined): sat is SatelliteConnectionInternal {
  const peer = sat && annexPeers.getPeer(sat.fingerprint);
  return !!sat && !!peer && !annexPeers.peerNeedsPairing(peer) && !sat.link.needsPairing && controllerReadsRunning && (sat.state === 'connected'
    || ((sat.state === 'disconnected' || sat.state === 'connecting') && ['incompatible', 'incompatible-local', 'incompatible-remote'].includes(sat.problem?.code ?? '')));
}
