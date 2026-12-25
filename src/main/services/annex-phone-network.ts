/** The Annex Network as a phone may see it. */
import { type AnnexClientInfo, parseAnnexClientInfo } from '../../shared/annex-client-info';
import { localAnnexClientInfo } from './annex-client-info';
import * as annexIdentity from './annex-identity';
import * as networkChannel from './annex-network-channel';
import * as membership from './annex-network-membership';
import * as annexPeers from './annex-peers';
import * as annexSettings from './annex-settings';
import { connectedPeerFingerprints, findPairedPeer, mobileSessionPeers } from './annex-sockets';

export const NETWORK_CAPABILITY = {
  version: 1,
  path: '/api/v1/mobile/network',
  membersPath: '/api/v1/mobile/network/members',
  event: 'network:changed',
  pairField: 'network',
} as const;

/** A machine in the network as a phone sees it. */
interface PhoneNetworkMember {
  fingerprint: string;
  /** Base64 Ed25519 public key; its hash is the fingerprint. */
  publicKey: string;
  name: string;
  icon: string;
  color: string;
  kind: 'desktop' | 'phone';
  /** Where to reach it (desktops). The pinned certificate decides whether an address is it. */
  hosts: string[];
  port?: number;
  /** SHA-256 of its TLS certificate, colon-separated: pin it. */
  certFingerprint: string;
  /** Its certificate (PEM), so it can be vouched for to another member. Desktops only. */
  certPem?: string;
  /** Connected to this desktop now (this desktop itself is always online). */
  online: boolean;
  /** The pairing that put it in the network (#3107); a removal names the pairing it ends. */
  pairingId?: string;
  /** This is the desktop answering. */
  self?: true;
  joinedAt: string;
  client?: AnnexClientInfo;
}

export function isPhoneMember(fingerprint: string | undefined): boolean {
  const peer = fingerprint ? findPairedPeer(fingerprint) : undefined;
  return peer?.role === 'member' && peer.kind === 'phone';
}

/**
 * The network as `principal` may see it. A phone that isn't a member (paired
 * one-to-one, or Annex Network off) sees only this desktop, with `joined: false`.
 */
export function networkForPhone(principal: string | undefined): { version: 1; joined: boolean; members: PhoneNetworkMember[]; removals: Array<{ fingerprint: string; removedAt: string; pairingId?: string; joinedAt?: string }> } {
  const joined = annexSettings.networkEnabled() && isPhoneMember(principal);
  // Given who it's for, the view of a device that isn't a member is just this machine.
  const view = membership.currentView(joined ? undefined : principal ?? '');
  const selfFp = annexIdentity.getIdentity()?.fingerprint.toLowerCase();
  const connected = new Set([...connectedPeerFingerprints(), ...networkChannel.connectedMembers()].map((f) => f.toLowerCase()));
  const members = view.members.map((m): PhoneNetworkMember => {
    const self = m.fingerprint.toLowerCase() === selfFp;
    const memberPeer = findPairedPeer(m.fingerprint);
    const client = self ? localAnnexClientInfo() : memberPeer ? annexPeers.readClientInfo(memberPeer) ?? parseAnnexClientInfo(mobileSessionPeers.get(m.fingerprint)?.client) : null;
    return {
      fingerprint: m.fingerprint, publicKey: m.publicKey, name: m.name, icon: m.icon, color: m.color, kind: m.kind,
      hosts: m.kind === 'desktop' ? m.hosts : [], ...(m.kind === 'desktop' && m.port && { port: m.port }),
      certFingerprint: m.certFingerprint,
      ...(m.kind === 'desktop' && m.certPem && { certPem: m.certPem }),
      online: self || connected.has(m.fingerprint.toLowerCase()),
      ...(client && { client }),
      ...(self && { self: true as const }),
      joinedAt: m.joinedAt,
      ...(m.pairingId && { pairingId: m.pairingId }),
    };
  });
  return { version: 1, joined, members, removals: joined ? view.removals : [] };
}
