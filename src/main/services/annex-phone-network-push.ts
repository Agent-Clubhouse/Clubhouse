/** Telling connected phones that the Annex Network changed. */
import { WebSocket } from 'ws';
import { broadcastAndBuffer, progressiveSeen, safeSend } from './annex-live-frames';
import * as networkChannel from './annex-network-channel';
import * as membership from './annex-network-membership';
import { isPhoneMember, networkForPhone } from './annex-phone-network';
import { NETWORK_UPDATED_EVENT } from './annex-progressive-snapshot';
import * as annexSettings from './annex-settings';
import { connectedPeerFingerprints, socketStillPaired, wsPeerFingerprints, wss } from './annex-sockets';
import { pendingCall } from './timing';

/** Sends a phone its network view on every connection it has open here, at once. */
export function tellPhoneNow(fingerprint: string): void {
  const frame = JSON.stringify({ type: 'network:changed', payload: networkForPhone(fingerprint) });
  for (const client of wss?.clients ?? []) {
    if (client.readyState === WebSocket.OPEN && wsPeerFingerprints.get(client) === fingerprint) safeSend(client, frame);
  }
}

/** Tells each member phone connected here that the network changed, with its new view. */
const networkPush = pendingCall(() => {
  for (const client of wss?.clients ?? []) {
    const fp = wsPeerFingerprints.get(client);
    if (client.readyState !== WebSocket.OPEN || !socketStillPaired(client) || !isPhoneMember(fp)) continue;
    safeSend(client, JSON.stringify({ type: 'network:changed', payload: networkForPhone(fp) }));
  }
  if (wss) bufferNetworkChange();
});

export function pushNetworkToPhones(): void { networkPush.start(100); }

/** The network as phones that take patches were last told of it. */
let networkTold: string | null = null;
/** Annex stopped: the next start tells its phones afresh. */
export function forgetNetworkTold(): void { networkTold = null; }

/** Buffers that the network changed. What it is now is added for each member phone as it's sent. */
function bufferNetworkChange(): void {
  if (!progressiveSeen || !annexSettings.networkEnabled()) return;
  const online = [...connectedPeerFingerprints(), ...networkChannel.connectedMembers()].map((f) => f.toLowerCase());
  const now = JSON.stringify([membership.currentView(), [...new Set(online)].sort()]);
  if (now === networkTold) return;
  networkTold = now;
  broadcastAndBuffer(NETWORK_UPDATED_EVENT, { patchVersion: 1 });
}
