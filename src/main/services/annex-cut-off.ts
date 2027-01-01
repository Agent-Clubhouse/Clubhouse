/** Closing a device's connections, shells and calls: when it is disconnected here, and when its pairing ends. */
import * as annexControl from './annex-control';
import { devicesChanged } from './annex-device-signal';
import { forgetReviewedBy } from './annex-full-events';
import * as networkChannel from './annex-network-channel';
import * as membership from './annex-network-membership';
import { backgroundLeases, endBackgroundLease } from './annex-parked-sockets';
import { awaitingFirstConnection, loggedRefusals } from './annex-peer-auth';
import * as annexPeers from './annex-peers';
import { isPhoneMember } from './annex-phone-network';
import { tellPhoneNow } from './annex-phone-network-push';
import { PEER_REVOKED_CLOSE_CODE } from './annex-reverse-io';
import { findPairedPeer, mobileSessionPeers, wsPeerFingerprints, wsPeerIncarnations, wss } from './annex-sockets';
import { shells } from './annex-terminals';
import { voiceDeviceEnded } from './annex-voice-calls';
import { logFailure } from './log-failure';
import { appLog } from './log-service';

/** Grace for a close frame to reach a well-behaved client before the socket is cut. */
const REVOKED_SOCKET_GRACE_MS = 250;

/** With `incarnation`: only `/ws` sockets admitted under that saved pairing, and control links are left to the caller. */
export function closePeerSockets(fingerprint: string, code: number, reason: string, hard = false, incarnation?: string): void {
  for (const lease of backgroundLeases.values()) {
    if (lease.fingerprint === fingerprint && (incarnation === undefined || lease.incarnation === incarnation)) endBackgroundLease(lease);
  }
  // Its control connections too: a revoked peer loses both directions, and pending requests fail as revoked.
  if (incarnation === undefined) annexControl.closeFor(fingerprint, hard ? 'both' : 'in', hard);
  if (!wss) return;
  for (const client of wss.clients) {
    if (wsPeerFingerprints.get(client) !== fingerprint) continue;
    if (incarnation !== undefined && (wsPeerIncarnations.get(client) ?? '') !== incarnation) continue;
    try { client.close(code, reason); } catch (err) {
      // telemetry-exempt: logged by logFailure; a hard cut terminates the socket next.
      logFailure('core:annex', 'Failed to close peer WebSocket connection', err, { fingerprint }, 'debug');
    }
    // Revoked: cut the socket rather than wait for the other end to finish the close.
    if (hard) {
      const timer = setTimeout(() => {
        try { client.terminate(); } catch { /* telemetry-exempt: the socket is already gone */ }
      }, REVOKED_SOCKET_GRACE_MS);
      timer.unref?.();
    }
  }
}

/**
 * Disconnect a peer's WebSockets. A paired peer stays paired and may reconnect.
 * A phone's session-only pairing ends here: it lasts until a desktop disconnect
 * or Annex stops (docs/mobile-control-v1.md), so it's removed like any pairing,
 * refreshing the device list and closing with the revoked code (#3105).
 */
export function disconnectPeer(fingerprint: string): void {
  appLog('core:annex', 'info', `disconnectPeer called`, { meta: { fingerprint } });
  if (mobileSessionPeers.has(fingerprint)) {
    // Only the session ends: a lasting pairing the same phone also holds stays, as removing one never ends the other.
    if (!annexPeers.getPeer(fingerprint)) {
      revokePeer(fingerprint);
      return;
    }
    mobileSessionPeers.delete(fingerprint);
    devicesChanged();
  }
  // Cut from the desktop on purpose: its shells end rather than wait for it (#3843).
  shells.endForDevice(fingerprint);
  closePeerSockets(fingerprint, 1000, 'disconnected_by_satellite');
  networkChannel.closeFor(fingerprint, 'in');
}

/** Ends the voice calls, shells and connections of a device no longer paired. */
function cutOffPeer(fingerprint: string): void {
  voiceDeviceEnded(fingerprint);
  shells.endForDevice(fingerprint);
  closePeerSockets(fingerprint, PEER_REVOKED_CLOSE_CODE, 'peer_not_paired', true);
  networkChannel.closeFor(fingerprint);
}

/**
 * Remove a pairing. The entry goes first, so any reconnect (REST or WebSocket)
 * is refused with 401 peer_not_paired, then its open sockets close.
 */
export function revokePeer(fingerprint: string): boolean {
  // Every member is told of a network member's removal before it's cut off (#3061); each decides whether it takes it.
  membership.noteLocalRemoval(fingerprint);
  // A removed phone hears it on its open connections now, before they're cut: its own fingerprint in removals (#3062).
  if (isPhoneMember(fingerprint)) tellPhoneNow(fingerprint);
  const wasSession = mobileSessionPeers.delete(fingerprint);
  if (wasSession) devicesChanged();
  const removed = annexPeers.removePeer(fingerprint) || wasSession;
  awaitingFirstConnection.delete(fingerprint);
  loggedRefusals.delete(fingerprint);
  // What it fetched whole was for this pairing: pairing again starts over (#2731).
  forgetReviewedBy(fingerprint);
  cutOffPeer(fingerprint);
  appLog('core:annex', 'info', 'Peer pairing removed', { meta: { fingerprint, removed } });
  return removed;
}

/**
 * A saved pairing ended, by any path: a removal here or by another member,
 * Forget, Retry, Reset Annex, a never-connected pairing dropped, or the same
 * computer paired again. Runs after the peer file changed. With no pairing
 * left, everything admitted under the old one is cut, as a revoke does. Paired
 * again, only connections it opened to this computer under the ended pairing
 * close: the new pairing's own connections come after and are left alone. A
 * phone's session-only pairing is its own lifetime and is not touched here.
 */
export function endConnectionsOfEndedPairing(fingerprint: string, incarnation: string): void {
  if (annexPeers.getPeer(fingerprint)) {
    // Paired again: end what was admitted under the old pairing only. The new pairing's sockets and shells stay.
    // A row that had no saved pairing gaining one ends nothing that was admitted.
    if (!incarnation) return;
    annexControl.closeFor(fingerprint, 'in', true);
    voiceDeviceEnded(fingerprint);
    shells.endForDevice(fingerprint, incarnation);
    closePeerSockets(fingerprint, PEER_REVOKED_CLOSE_CODE, 'peer_not_paired', true, incarnation);
    return;
  }
  if (mobileSessionPeers.has(fingerprint)) return;
  awaitingFirstConnection.delete(fingerprint);
  cutOffPeer(fingerprint);
}

/**
 * Cuts a peer's open sockets if it is no longer a paired controller here, for
 * example after this machine paired with it as a satellite, or forgot it.
 */
export function closeSocketsUnlessController(fingerprint: string): void {
  const peer = findPairedPeer(fingerprint);
  if (annexPeers.controlsThisMachine(peer) && peer!.tlsCertificateFingerprint) return;
  awaitingFirstConnection.delete(fingerprint);
  voiceDeviceEnded(fingerprint);
  shells.endForDevice(fingerprint);
  closePeerSockets(fingerprint, PEER_REVOKED_CLOSE_CODE, 'peer_not_paired', true);
}
