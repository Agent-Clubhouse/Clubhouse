import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { AnnexPeer, AnnexSettings } from '../../shared/types';
import {
  abortSatelliteRequests, canReachMachine, controllerReadCurrent, controllerReadObservations, controllerReadTrust,
  getControllerReadObservation, leaseRetirement, noteReachability, onMachineReachable, pausedControllerReads,
  reachableMachines, retireControllerReadRevision, reverseControllerReadReady, satelliteRequests, satelliteStreamCurrent,
  setControllerReadsRunning, updateRecoveryDirectReady, type SatelliteRequestLease,
} from './annex-client-reach';
import { newSatellite, satellites, type SatelliteConnectionInternal, type SatelliteStream } from './annex-client-satellites';
import * as control from './annex-control';
import * as peers from './annex-peers';
import * as settings from './annex-settings';

const key = 'aa:bb';
let peer: AnnexPeer;
let sat: SatelliteConnectionInternal;
let config: AnnexSettings;
let accepted: boolean;
let epoch: number;

beforeEach(() => {
  peer = {
    fingerprint: key, alias: 'Studio', icon: 'computer', color: 'blue', role: 'member', kind: 'desktop',
    publicKey: 'key', pairedAt: '2026-01-01', lastSeen: '2026-01-02', tlsCertificateFingerprint: 'pin', tlsCertificatePem: 'pem',
  };
  sat = newSatellite(peer, 'disconnected');
  satellites.set(key, sat);
  config = settings.settingsFromPrimary({ enableClient: true });
  accepted = true;
  epoch = 7;
  vi.spyOn(settings, 'getSettings').mockReturnValue(config);
  vi.spyOn(peers, 'getPeer').mockImplementation(fp => fp === peer.fingerprint ? peer : undefined);
  vi.spyOn(control, 'getLinkReadiness').mockImplementation(() => ({ acceptedHere: accepted, openedHere: false }));
  vi.spyOn(control, 'getAcceptedLinkEpoch').mockImplementation(() => epoch);
  setControllerReadsRunning(true);
});

afterEach(() => {
  setControllerReadsRunning(false);
  satellites.clear();
  controllerReadObservations.clear();
  satelliteRequests.clear();
  pausedControllerReads.clear();
  reachableMachines.clear();
  vi.restoreAllMocks();
});

describe('reverse controller reads', () => {
  it.each([
    ['stopped client', () => setControllerReadsRunning(false)],
    ['disabled client', () => { config.enableClient = false; }],
    ['disabled network', () => { config.networkEnabled = false; }],
    ['paused reads', () => pausedControllerReads.add(key)],
    ['halted link', () => sat.link.haltFor('clock')],
    ['satellite role', () => { peer.role = 'satellite'; }],
    ['phone', () => { peer.kind = 'phone'; }],
    ['pending membership', () => { peer.networkPending = true; }],
    ['missing pin', () => { delete peer.tlsCertificateFingerprint; }],
    ['incomplete pairing', () => { delete peer.tlsCertificatePem; }],
    ['no accepted link', () => { accepted = false; }],
  ] as const)('blocks a previously available route with %s', (_reason, change) => {
    expect(reverseControllerReadReady(key)).toBe(true);
    change();
    expect(reverseControllerReadReady(key)).toBe(false);
  });

  it('tracks revisions by normalized identity, ignoring display changes but retiring old trust and link epochs', () => {
    const first = getControllerReadObservation('AA:BB');
    expect(first.ready).toBe(true);
    peer.alias = 'Renamed';
    expect(getControllerReadObservation(key)).toEqual(first);
    peer.tlsCertificateFingerprint = 'new pin';
    const repinned = getControllerReadObservation(key);
    expect(repinned.revision).toBeGreaterThan(first.revision);
    epoch++;
    const replaced = getControllerReadObservation(key);
    expect(replaced.revision).toBeGreaterThan(repinned.revision);
    pausedControllerReads.add(key);
    const paused = getControllerReadObservation(key);
    expect(paused.ready).toBe(false);
    expect(paused.revision).toBeGreaterThan(replaced.revision);
  });

  it('rejects aborted reads and retires a revision even when the route is unchanged', () => {
    const lease = {
      fingerprint: key, controller: new AbortController(), trust: controllerReadTrust(key),
      revision: getControllerReadObservation(key).revision,
    };
    expect(controllerReadCurrent(lease)).toBe(true);
    expect(controllerReadCurrent({ ...lease, trust: 'prior pairing' })).toBe(false);
    lease.controller.abort();
    expect(controllerReadCurrent(lease)).toBe(false);
    lease.controller = new AbortController();
    retireControllerReadRevision(key);
    expect(controllerReadCurrent(lease)).toBe(false);
    expect(getControllerReadObservation(key).revision).toBeGreaterThan(lease.revision);
    pausedControllerReads.add(key);
    const paused = getControllerReadObservation(key);
    expect(controllerReadCurrent({ ...lease, revision: paused.revision })).toBe(false);
  });
});

function request(fingerprint: string, via: SatelliteRequestLease['via']): SatelliteRequestLease {
  const lease = {
    fingerprint, via, controller: new AbortController(), trust: controllerReadTrust(fingerprint),
    satellite: satellites.get(fingerprint), connectionEpoch: 1, linkEpoch: epoch,
  };
  satelliteRequests.add(lease);
  return lease;
}

describe('request and stream ownership', () => {
  it('distinguishes lost transport from changed pairing or device kind', () => {
    expect(controllerReadTrust('unknown')).toBeUndefined();
    const lease = request(key, 'reverse');
    accepted = false;
    expect(leaseRetirement(lease)).toBe('transport_unavailable');
    peer.kind = 'phone';
    expect(leaseRetirement(lease)).toBe('authorization_revoked');
    peer.kind = 'desktop';
    peer.pairingId = 'new pairing';
    expect(leaseRetirement(lease)).toBe('authorization_revoked');
  });

  it('can cancel one peer’s reverse requests, both routes for that peer, or all requests', () => {
    const direct = request(key, 'direct');
    const reverse = request(key, 'reverse');
    const other = request('cc', 'reverse');
    abortSatelliteRequests('AA:BB', true);
    expect(reverse.controller.signal.aborted).toBe(true);
    expect(direct.controller.signal.aborted).toBe(false);
    expect(other.controller.signal.aborted).toBe(false);
    abortSatelliteRequests(key);
    expect(direct.controller.signal.aborted).toBe(true);
    expect(other.controller.signal.aborted).toBe(false);
    const otherDirect = request('cc', 'direct');
    expect(() => abortSatelliteRequests(undefined, true)).not.toThrow();
    expect(other.controller.signal.aborted).toBe(true);
    expect(otherDirect.controller.signal.aborted).toBe(false);
    abortSatelliteRequests();
    expect(otherDirect.controller.signal.aborted).toBe(true);
  });

  it('requires the registered satellite, its exact stream and the connected socket', () => {
    const ws = new WebSocket(null);
    const stream: SatelliteStream = { via: 'direct', ws, snapshotAccepted: false };
    sat.stream = stream;
    sat.link.attach(ws);
    expect(satelliteStreamCurrent(sat, stream)).toBe(false);
    sat.state = 'connected';
    expect(satelliteStreamCurrent(sat, stream)).toBe(true);
    expect(satelliteStreamCurrent(sat, { ...stream })).toBe(false);
    satellites.set(key, newSatellite(peer, 'connected'));
    expect(satelliteStreamCurrent(sat, stream)).toBe(false);
    satellites.set(key, sat);
    sat.link.release('gone');
    expect(satelliteStreamCurrent(sat, stream)).toBe(false);
  });

  it('retires a reverse stream on a direct takeover, loss of readiness, re-pair or link replacement', () => {
    const stream: SatelliteStream = { via: 'reverse', trust: controllerReadTrust(key), linkEpoch: epoch, snapshotAccepted: true };
    sat.stream = stream;
    expect(satelliteStreamCurrent(sat, stream)).toBe(true);
    sat.state = 'connected';
    expect(satelliteStreamCurrent(sat, stream)).toBe(false);
    sat.state = 'connecting';
    const ws = new WebSocket(null);
    sat.link.attach(ws);
    expect(satelliteStreamCurrent(sat, stream)).toBe(false);
    ws.close();
    expect(satelliteStreamCurrent(sat, stream)).toBe(true);
    accepted = false;
    expect(satelliteStreamCurrent(sat, stream)).toBe(false);
    accepted = true;
    peer.pairingId = 'changed';
    expect(satelliteStreamCurrent(sat, stream)).toBe(false);
    delete peer.pairingId;
    epoch++;
    expect(satelliteStreamCurrent(sat, stream)).toBe(false);
  });
});

describe('reachability notifications', () => {
  it('allows an inbound-only member even before a satellite record exists', () => {
    satellites.clear();
    expect(canReachMachine('AA:BB')).toBe(true);
    expect(canReachMachine('other')).toBe(false);
  });

  it('uses the paired spelling for lookup, and lowercase names when notifying current listeners', () => {
    peer.fingerprint = 'Aa:Bb';
    satellites.clear();
    sat = newSatellite(peer, 'disconnected');
    satellites.set(sat.id, sat);
    expect(canReachMachine('AA:BB')).toBe(true);

    const late = vi.fn();
    let stopLate: (() => void) | undefined;
    const off = onMachineReachable(() => { stopLate ??= onMachineReachable(late); });
    try {
      noteReachability();
      expect(late).not.toHaveBeenCalled();
      accepted = false;
      noteReachability();
      accepted = true;
      noteReachability();
      expect(late).toHaveBeenCalledExactlyOnceWith(key);
    } finally {
      off();
      stopLate?.();
    }
  });

  it('announces first reach and returning routes, suppressing a second route joining for the first time', () => {
    const notify = vi.fn();
    const off = onMachineReachable(notify);
    function observe(routes: 'direct' | 'reverse' | 'both' | 'none', notifications: number) {
      sat.state = routes === 'direct' || routes === 'both' ? 'connected' : 'disconnected';
      accepted = routes === 'reverse' || routes === 'both';
      noteReachability();
      expect(notify).toHaveBeenCalledTimes(notifications);
    }
    try {
      observe('reverse', 1);
      observe('both', 1);
      observe('both', 1);
      observe('direct', 1);
      observe('direct', 1);
      observe('both', 2);
      observe('reverse', 2);
      observe('reverse', 2);
      observe('both', 3);
      observe('none', 3);
      expect(reachableMachines.size).toBe(0);
      observe('direct', 4);
      observe('both', 4);
    } finally { off(); }
  });
});

describe('direct update recovery', () => {
  it.each([
    ['disconnected', 'incompatible', true],
    ['connecting', 'incompatible-local', true],
    ['disconnected', 'incompatible-remote', true],
    ['discovering', 'incompatible', false],
    ['disconnected', 'timeout', false],
  ] as const)('when %s with %s, recovery availability is %s', (state, code, ready) => {
    sat.state = state;
    sat.problem = { code };
    expect(updateRecoveryDirectReady(sat)).toBe(ready);
  });

  it('requires a running client and a valid pairing even on a live transport', () => {
    sat.state = 'connected';
    expect(updateRecoveryDirectReady(sat)).toBe(true);
    setControllerReadsRunning(false);
    expect(updateRecoveryDirectReady(sat)).toBe(false);
    setControllerReadsRunning(true);
    sat.link.haltFor('mismatch');
    expect(updateRecoveryDirectReady(sat)).toBe(false);
    sat.link.allowTries();
    delete peer.tlsCertificatePem;
    expect(updateRecoveryDirectReady(sat)).toBe(false);
    expect(updateRecoveryDirectReady(undefined)).toBe(false);
  });
});
