import { createHash } from 'crypto';
import type { AnnexPeer } from '../../shared/types';
import * as annexPeers from './annex-peers';
import { savedPairingIncarnation } from './annex-pairing-incarnation';

/** Private durable owner; neither this value nor the incarnation is part of a projection. */
export function artifactPeerOwner(peer: AnnexPeer | undefined): string | undefined {
  if (!peer || peer.role !== 'member' || peer.kind !== 'desktop' || peer.networkPending || annexPeers.peerNeedsPairing(peer)) return undefined;
  const incarnation = savedPairingIncarnation(peer);
  if (!incarnation) return undefined; // session-only pairs cannot join the network, and never borrow saved shadows
  return createHash('sha256').update('artifact-saved-owner-v1\0').update(JSON.stringify([peer.fingerprint, annexPeers.trustOf(peer), incarnation])).digest('hex');
}
