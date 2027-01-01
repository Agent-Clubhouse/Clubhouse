/** Connecting to paired computers: finding them, which address to try, the pinned connection, its heartbeat, retries, and when to stop trying. */
import { WebSocket } from 'ws';
import { ANNEX_CLIENT_HEADER, ANNEX_SERVER_HEADER, parseAnnexClientHeader, serializeAnnexClientHeader } from '../../shared/annex-client-info';
import { classifyConnectionError, classifyRefusal } from '../../shared/annex-problems';
import { SNAPSHOT_VERSIONS } from '../../shared/annex-snapshot-protocol';
import { DESKTOP_CLIENT_APPROVAL_FEATURES } from '../../shared/approval-features';
import { IPC } from '../../shared/ipc-channels';
import type { AnnexPeer } from '../../shared/types';
import { connectAuthMode, connectStarted, recordHeartbeatRtt, recordReconnectScheduled, resetConnectLoop } from '../telemetry/annex-telemetry';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { localAnnexClientInfo } from './annex-client-info';
import { abortSatelliteRequests, pausedControllerReads } from './annex-client-reach';
import { confirmConnectivity, newSatellite, type SatelliteConnectionInternal, satellites, satelliteUrl } from './annex-client-satellites';
import {
  abortControllerReads, broadcastSatellitesChanged, haltSatellite, handleSatelliteMessage, markNeedsPairing, NEEDS_PAIRING_CODE,
  NEEDS_PAIRING_MESSAGE, needsPairingRefusalFor, type PairingRefusal, pinnedTlsOptionsFor, retireSatelliteStream, setState,
} from './annex-client-streams';
import * as annexControl from './annex-control';
import { AnnexDiscovery, type DiscoveredService, type ServiceAddress } from './annex-discovery';
import { annexLinkHealth, annexLinkId, type AnnexLiveLink, annexTransport } from './annex-link-status';
import * as networkChannel from './annex-network-channel';
import * as annexPeers from './annex-peers';
import { type ReachAddress, reachCandidates, routeCollision } from './annex-reach';
import * as annexSettings from './annex-settings';
import { annexStatusChanged } from './annex-status-signal';
import * as annexTls from './annex-tls';
import { refusedUpgradeCode } from './annex-wire';
import { RECONNECT_BASE_MS, RECONNECT_JITTER, RECONNECT_MAX_MS } from './backoff-constants';
import { appLog } from './log-service';
import { backoff } from './timing';

const reconnectBackoff = backoff(RECONNECT_BASE_MS, RECONNECT_MAX_MS, RECONNECT_JITTER);

let nextStatusConnection = 0;
const statusConnectedAt = new WeakMap<WebSocket, { connectedAt: string; epoch: number }>();

// Heartbeat constants
export const HEARTBEAT_INTERVAL_MS = 30_000;  // 30s ping
export const PONG_TIMEOUT_MS = 30_000;        // 30s pong timeout → dead (a pong can wait behind a snapshot on a slow link)

export function broadcastDiscoveredChanged(): void {
  broadcastToAllWindows(IPC.ANNEX_CLIENT.DISCOVERED_CHANGED, getDiscoveredServices());
  annexStatusChanged();
}

const CERT_EXPIRED_MESSAGE = "That computer's certificate has expired. Pair again to connect.";
const CERT_NOT_YET_VALID_MESSAGE = "That computer's certificate isn't valid yet. Check the date and time on both computers, then retry.";
const certMismatchMessage = (alias: string) => `${alias} showed a different certificate. If it was reset, pair again.`;
/** TLS errors meaning the server showed a certificate other than the pinned one. */
export const MISMATCH_CODES = ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID'];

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
export let ownListenerPorts: () => { mainPort?: number; pairingPort?: number } = () => ({});

export function setOwnListenerPortsProvider(provider: (() => { mainPort?: number; pairingPort?: number }) | null): void {
  ownListenerPorts = provider ?? (() => ({}));
}

/** Whether the satellite's current address is a loopback one on this machine's own Annex port. */
function hitsOwnListener(sat: SatelliteConnectionInternal): boolean {
  return !!sat.host && !!sat.mainPort && routeCollision({ host: sat.host, port: sat.mainPort }, ownListenerPorts(), [])?.kind === 'own-listener';
}

export async function connectToSatellite(sat: SatelliteConnectionInternal): Promise<void> {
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
        // telemetry-exempt: logged as a warning without the frame content.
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
    // telemetry-exempt: the failure becomes a disconnected state with its message, and a reconnect is scheduled.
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
export function resetReconnect(sat: SatelliteConnectionInternal): void {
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
export function candidatesFor(sat: SatelliteConnectionInternal): ReachAddress[] {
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
export function useCandidate(sat: SatelliteConnectionInternal, candidates: ReachAddress[]): void {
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
export function restorePairedSatellites(): void {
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

export function disconnectSatellite(sat: SatelliteConnectionInternal): void {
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

export const discovery = new AnnexDiscovery({ paired: pairedComputerAnnounced, changed: broadcastDiscoveredChanged });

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

export function getDiscoveredServices(): DiscoveredService[] {
  return discovery.list();
}

export function scan(): void {
  // Clear discovered services on rescan so stale entries are dropped
  discovery.clear();
  broadcastDiscoveredChanged();
  discovery.stop();
  discovery.start();
}
