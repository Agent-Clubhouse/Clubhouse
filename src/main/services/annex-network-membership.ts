/**
 * Annex Network membership (#3061): who is in the network, and how joins and removals travel.
 *
 * A member is a paired peer with role `member` (`annex-peers.json`). This module
 * keeps the rest: removals (kept, so members that were off learn of them) and
 * which members have confirmed each join and removal. It talks over the
 * membership channel (`annex-network-channel.ts`), and only to members.
 *
 * - Pairing a new desktop with any member makes it a member there; that member
 *   then tells the others, and each of them pins it and connects to it.
 * - Removing a device here tells every member. Each removes it when it hears so
 *   from a member it paired with itself, or from the device being removed. Any other
 *   member keeps the device until it's removed there, and is shown as still having it.
 *   A member that was off hears on its next connection, and decides the same way.
 * - A removal that names this computer waits for the person here to answer.
 * - Every channel opens with each side's full view (`members`), so the two
 *   catch up both ways. A change is sent to every connected member as a new full
 *   view; the same view arriving twice changes nothing.
 * - A member is trusted because a member vouches for it, and its record proves
 *   itself: the public key hashes to its fingerprint, and the certificate to its
 *   certificate fingerprint. Direct only: members connect to each other, never
 *   through another.
 */
import { randomUUID } from 'crypto';
import { createSettingsStore } from './settings-store';
import * as knownCertificates from './annex-known-certificates';
import type { DisplayInput, DisplayReceipt } from './display-settings';
import type { AnnexPeer } from '../../shared/types';
import type { AnnexLeaveRequest } from '../../shared/annex-leave-request';
import { normalizeAnnexDeviceName } from '../../shared/annex-device-name';
import {
  NETWORK_PROTOCOL_VERSION,
  type NetworkMember,
  type NetworkMessage,
  type NetworkRemoval,
} from '../../shared/annex-network-protocol';
import { listenerSet } from '../util/listener-set';
import { rowsByIdentity } from './annex-pairing-incarnation';
import * as annexPeers from './annex-peers';
import * as annexIdentity from './annex-identity';
import * as annexSettings from './annex-settings';
import * as annexTls from './annex-tls';
import * as networkChannel from './annex-network-channel';
import { devicesChanged } from './annex-device-signal';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import { hostPortsWithFallback, isPrivateHost, shareableEndpoints } from './annex-reach';

// ---------------------------------------------------------------------------
// Stored state
// ---------------------------------------------------------------------------

interface MembershipState {
  /** Devices removed from the network, newest removal per device. */
  removals: NetworkRemoval[];
  /** `join:<fp>` or `remove:<fp>` → fingerprints of members whose view shows it. */
  confirmations: Record<string, string[]>;
  /** `remove:<fp>` → fingerprints of members whose view still lists that device, for removals made here. */
  stillOn?: Record<string, string[]>;
  /** Latest rename seen per device (ISO time), so an older one never wins. */
  renamedAt: Record<string, string>;
  /** What a renamed device calls itself: hearing that name again isn't a newer rename. */
  renamedFrom?: Record<string, string>;
  /** Names of removed devices, for showing where a removal is confirmed. */
  removedNames: Record<string, string>;
  /** Kinds of removed devices, so a removed phone is shown as one. */
  removedKinds?: Record<string, 'desktop' | 'phone'>;
  /** When this machine last joined a network by pairing (ISO): an older removal of it is stale. */
  selfJoinedAt?: string;
  /** The pairing that put this machine in its network (#3107), as members know it. */
  selfPairing?: { id: string; joinedAt: string };
  /** Removal traffic from an unconfirmed sender, bound to its current pin and pairing. */
  deferredRemovals?: Record<string, { certFingerprint?: string; pairingId?: string; removals: NetworkRemoval[] }>;
  /**
   * A removal of this computer, until the person here leaves or it's paired again. Never in `removals`
   * before they leave, so it isn't passed on. While it stands, no new member is taken (`refusesNewMember`).
   */
  leaveRequest?: HeldLeaveRequest;
}

interface HeldLeaveRequest {
  id: string;
  removal: NetworkRemoval;
  /** The member that delivered it, and its name then. */
  from: string;
  fromName: string;
  /** The person here turned it down, so hearing it again doesn't ask again. */
  kept?: true;
}

const EMPTY: MembershipState = { removals: [], confirmations: {}, renamedAt: {}, removedNames: {} };
const store = createSettingsStore<MembershipState>('annex-network.json', EMPTY, undefined, { mode: 0o600 });

function state(): MembershipState {
  const s = store.get();
  return {
    removals: s.removals ?? [], confirmations: s.confirmations ?? {}, renamedAt: s.renamedAt ?? {}, removedNames: s.removedNames ?? {}, removedKinds: s.removedKinds ?? {},
    ...(s.stillOn && { stillOn: s.stillOn }),
    ...(s.renamedFrom && { renamedFrom: s.renamedFrom }),
    ...(s.selfJoinedAt && { selfJoinedAt: s.selfJoinedAt }),
    ...(s.selfPairing && { selfPairing: s.selfPairing }),
    ...(s.deferredRemovals && { deferredRemovals: s.deferredRemovals }),
    ...(s.leaveRequest && { leaveRequest: s.leaveRequest }),
  };
}

/**
 * The saved row for an identity, whatever the case it was saved in (rows keep their
 * original spelling). More than one spelling of the same identity is ambiguous: refused.
 */
function savedRowFor(fingerprint: string): { peer?: AnnexPeer; ambiguous: boolean } {
  const rows = rowsByIdentity(annexPeers.listPeers()).get(lower(fingerprint)) ?? [];
  if (rows.length > 1) return { ambiguous: true };
  return { peer: rows[0], ambiguous: false };
}

/**
 * Records every saved row's certificate durably, before any row can end. A saved row's
 * certificate is current: only a local pairing sets or changes one, and a network join
 * passed the check against this record. An identity saved under more than one spelling
 * keeps what was recorded before. Returns false when the record couldn't be written.
 */
function keepSavedCertificates(): boolean {
  return knownCertificates.recordCertificates([...rowsByIdentity(annexPeers.listPeers())].flatMap(([fingerprint, peers]) =>
    peers.map((peer) => ({ fingerprint, certificate: peer.tlsCertificateFingerprint, replace: peers.length === 1 }))));
}

/** Removals kept. A view must stay well under the protocol's limit (NETWORK_MEMBERS_MAX * 4). */
const REMOVALS_KEPT = 200;

const changeListeners = listenerSet();

/** Hears every change to the membership (for pushing it to phones, #3062). */
export const onMembershipChanged = changeListeners.on;

/** Saves, and settles once it's on disk. What's in memory is `next` either way. */
function write(next: MembershipState): Promise<void> {
  if (next.removals.length > REMOVALS_KEPT) {
    next.removals = [...next.removals].sort((x, y) => Date.parse(y.removedAt) - Date.parse(x.removedAt)).slice(0, REMOVALS_KEPT);
  }
  const written = Promise.resolve(store.save(next));
  devicesChanged();
  changeListeners.emitToCurrent();
  return written;
}

function save(next: MembershipState): void {
  void write(next).catch((err: unknown) => {
    logFailure('core:annex', 'Could not save Annex Network state', err);
  });
}

const lower = (fp: string) => fp.toLowerCase();

// ---------------------------------------------------------------------------
// Hooks (set at start, so this module needs no client or server import)
// ---------------------------------------------------------------------------

interface Hooks {
  /** Start connecting to a member this machine just learned of. */
  connect: (fingerprint: string) => void;
  /** End everything with a device: forget it as a satellite, revoke it, close its sockets. */
  endDevice: (fingerprint: string) => void;
}

let hooks: Hooks | null = null;
let unsubscribe: (() => void) | null = null;

/** Starts listening on the membership channel. Called once at startup. */
export function initNetworkMembership(h: Hooks): void {
  hooks = h;
  // Pins saved before this record existed: recorded now, before any row can end. A failure here is
  // retried by every removal, which refuses to end a row whose certificate isn't recorded.
  keepSavedCertificates();
  networkChannel.setMembersProvider(currentView);
  networkChannel.setSelfPairingProvider(() => state().selfPairing);
  networkChannel.setUnknownPeerReasonProvider(unknownPeerReason);
  unsubscribe?.();
  unsubscribe = networkChannel.onNetworkMessage(onMessage);
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

/** A member peer as the protocol describes it. */
function toMember(peer: AnnexPeer): NetworkMember | null {
  if (!peer.tlsCertificateFingerprint || !peer.tlsCertificatePem) return null;
  // Routes this machine saved for itself (loopback forwards, typed addresses, the address it paired
  // through) are never shared, nor is a port only they use (#3608). A host the device gave is shared at
  // the port it gave. Only announcements can vouch for loopback.
  const shared = shareableEndpoints(peer);
  // The v1 wire contract has one port: the announced one, else the default when a shared endpoint uses it,
  // else the most recently reached shared endpoint's.
  const port = peer.announcedReach ? peer.announcedReach.port
    : shared.some((e) => e.port === peer.mainPort) ? peer.mainPort : shared[0]?.port;
  const hosts = [...new Set([
    ...(peer.announcedReach?.hosts ?? []),
    ...shared.filter((e) => e.port === port).map((e) => e.host),
  ])].slice(0, 8);
  return {
    fingerprint: peer.fingerprint,
    publicKey: peer.publicKey,
    certFingerprint: peer.tlsCertificateFingerprint,
    certPem: peer.tlsCertificatePem,
    name: (peer.alias || 'Computer').slice(0, 200),
    icon: peer.icon || 'computer',
    color: peer.color || 'indigo',
    kind: peer.kind ?? 'desktop',
    hosts,
    ...(port && port > 0 && { port }),
    joinedAt: peer.pairedAt || new Date(0).toISOString(),
    ...(peer.pairingId && { pairingId: peer.pairingId }),
  };
}

/** Peers that are members of this machine's network. */
export function memberPeers(): AnnexPeer[] {
  return annexPeers.listPeers().filter((p) => p.role === 'member' && !annexPeers.peerNeedsPairing(p));
}

/**
 * Everything this machine knows: itself, its members, and the removals it has
 * seen. Given `to`, a device that isn't a member (or with Annex Network off)
 * hears only about this machine.
 *
 * A removal is told before the device's row goes, so a member one of these removals
 * ends isn't listed: otherwise that last view would say the device is still here.
 */
export function currentView(to?: string): { members: NetworkMember[]; removals: NetworkRemoval[] } {
  const members: NetworkMember[] = [];
  const self = networkChannel.localMember();
  if (self) members.push(self);
  if (to !== undefined && (!annexSettings.networkEnabled() || annexPeers.getPeer(to)?.role !== 'member')) {
    return { members, removals: [] };
  }
  const s = state();
  for (const peer of memberPeers()) {
    if (removedSince({ ...pairingOf(peer), fingerprint: peer.fingerprint }, s)) continue;
    const m = toMember(peer);
    if (m) members.push(m);
  }
  return { members, removals: s.removals };
}

/** Only members hear about the network. */
function toMembers(): (fp: string) => boolean {
  const members = new Set(memberPeers().map((p) => lower(p.fingerprint)));
  return (fp) => members.has(lower(fp));
}

/** Sends this computer's view to every connected member, or only to `only`. */
function sendView(only?: string): void {
  if (!annexSettings.networkEnabled()) return;
  const view = currentView();
  const accepts = toMembers();
  const told: string[] = [];
  networkChannel.broadcast({ v: NETWORK_PROTOCOL_VERSION, type: 'members', members: view.members, removals: view.removals }, (fp) => {
    if (!accepts(fp) || (only !== undefined && lower(fp) !== lower(only))) return false;
    told.push(fp);
    return true;
  });
  appLog('core:annex', 'info', 'Sent Annex Network joins to connected members', {
    meta: { members: view.members.map((m) => ({ fingerprint: m.fingerprint, pairingId: m.pairingId })), told },
  });
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/** The record proves itself: key → fingerprint, certificate → certificate fingerprint. */
function proves(member: NetworkMember): boolean {
  if (!member.certPem) return false;
  try {
    return lower(annexIdentity.computeFingerprint(member.publicKey)) === lower(member.fingerprint)
      && annexTls.sameCertificateFingerprint(annexTls.certificateFingerprint(member.certPem), member.certFingerprint)
      // Consistency only, not proof of possession: the transport reads identity from the CN, so a
      // certificate naming another identity is refused. Anyone can mint one naming this identity.
      && annexTls.certificateNamesIdentity(member.certPem, member.fingerprint);
  } catch { // telemetry-exempt: a record that can't be read doesn't prove itself
    return false;
  }
}

function removalOf(fingerprint: string, s: MembershipState = state()): NetworkRemoval | undefined {
  return s.removals.find((r) => lower(r.fingerprint) === lower(fingerprint));
}

/** Devices removed from the network and not paired here since: lower-case fingerprint to removal time (ms). */
export function removedDevices(): Map<string, number> {
  const saved = new Set(annexPeers.listPeers().map((p) => lower(p.fingerprint)));
  return new Map(state().removals
    .map((r): [string, number] => [lower(r.fingerprint), Date.parse(r.removedAt)])
    .filter(([fp, at]) => !saved.has(fp) && !isSelf(fp) && Number.isSafeInteger(at)));
}

/** Why an unrecognized inbound identity is refused, without exposing certificates. */
export function unknownPeerReason(fingerprint: string): 'removed' | 'unknown' {
  return removalOf(fingerprint) ? 'removed' : 'unknown';
}

/** A pairing into the network: its id (when known) and its join time, set together and never moved apart (#3107). */
interface Pairing { pairingId?: string; joinedAt: string }

const pairingOf = (peer: AnnexPeer): Pairing => ({ pairingId: peer.pairingId, joinedAt: peer.pairedAt || new Date(0).toISOString() });

/** Whether `a` is a later pairing than `b`: another id, joined later. The same id is the same pairing. */
function laterPairing(a: Pairing, b: Pairing): boolean {
  if (a.pairingId && a.pairingId === b.pairingId) return false;
  return Date.parse(a.joinedAt) > Date.parse(b.joinedAt);
}

/**
 * Whether a removal ends a pairing: the one it names, or an older one; never a
 * later one (#3107). A record whose pairing isn't known yet (a desktop this
 * machine just paired with) counts as the one named. A removal from before
 * removals named their pairing is compared by its time.
 */
function endsPairing(removal: NetworkRemoval, pairing: Pairing): boolean {
  if (removal.pairingId) {
    if (!pairing.pairingId || pairing.pairingId === removal.pairingId) return true;
    return !!removal.joinedAt && Date.parse(pairing.joinedAt) <= Date.parse(removal.joinedAt);
  }
  return Date.parse(removal.removedAt) >= Date.parse(pairing.joinedAt);
}

/** Whether a kept removal covers one that arrives: it ends a later pairing, or the same one no earlier. */
function covers(known: NetworkRemoval, incoming: NetworkRemoval): boolean {
  if (known.pairingId && incoming.pairingId && known.pairingId !== incoming.pairingId && known.joinedAt && incoming.joinedAt) {
    return Date.parse(known.joinedAt) > Date.parse(incoming.joinedAt);
  }
  return Date.parse(known.removedAt) >= Date.parse(incoming.removedAt);
}

/** Removed since it joined: a removal ends the pairing it names and older ones, never a later one. */
function removedSince(member: Pairing & { fingerprint: string }, s: MembershipState): boolean {
  const removal = removalOf(member.fingerprint, s);
  return !!removal && endsPairing(removal, member);
}

/** Learns which pairing put this machine in its network, from a member's record of it. */
function learnSelfPairing(member: NetworkMember, s: MembershipState): boolean {
  // When it isn't known, or the network has a later pairing of this machine (a phone joined it again on a
  // desktop that had removed it). Nobody mints for a member that offers its own pairing, so a later one is real.
  if (!member.pairingId) return false;
  const known = s.selfPairing;
  if (known && !laterPairing(member, { pairingId: known.id, joinedAt: known.joinedAt })) return false;
  s.selfPairing = { id: member.pairingId, joinedAt: member.joinedAt };
  return true;
}

/** A pairing as the pairing exchange carries it: an id and its join time. */
export interface PairingRecord { id: string; joinedAt: string }

const PAIRING_ID = /^[A-Za-z0-9-]{8,64}$/;

/** A pairing record that holds together, from a pairing request or answer. */
export function readPairing(value: unknown): PairingRecord | undefined {
  const v = value as { id?: unknown; joinedAt?: unknown } | null;
  if (!v || typeof v.id !== 'string' || !PAIRING_ID.test(v.id) || typeof v.joinedAt !== 'string' || Number.isNaN(Date.parse(v.joinedAt))) return undefined;
  return { id: v.id, joinedAt: v.joinedAt };
}

/** Private association evidence for display consumers only; not a pairing/permission decision or wire DTO. */
export interface OwnPairingDisplayEvidence {
  state: 'ok' | 'unavailable';
  inputs: DisplayInput[];
  /** undefined when current association cannot be proven; false for a mismatching publication. */
  matches(reference: unknown): boolean | undefined;
}
function loadedOwnPairingForDisplay(): PairingRecord | undefined {
  // No yield or callback between guard/get. Check this on EVERY read, including
  // receipt rechecks after awaits/resets. Never initialize a store for display.
  if (!store.hasLoaded?.()) return undefined;
  const value = store.get()?.selfPairing;
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.id !== 'string' || value.id.length > 64
    || typeof value.joinedAt !== 'string' || value.joinedAt.length > 128) return undefined;
  return readPairing({ id: value.id, joinedAt: value.joinedAt });
}
/** Separate scope retains only two bounded selected scalars, no cache/record/config/caller objects. */
function pairingDisplayObservation(id: string | undefined, joinedAt: string | undefined): { value: OwnPairingDisplayEvidence; receipt: DisplayReceipt } {
  const receipt: DisplayReceipt = { current: () => { try { const now = loadedOwnPairingForDisplay(); return now?.id === id && now?.joinedAt === joinedAt; } catch { /* telemetry-exempt: a failed read means the displayed pairing is no longer current. */ return false; } } };
  return { receipt, value: {
    state: id !== undefined && joinedAt !== undefined ? 'ok' : 'unavailable',
    inputs: [{ field: 'Existing host network pairing metadata', source: 'host-cache', observedAt: Date.now() }],
    matches(reference) {
      if (id === undefined || !receipt.current()) return undefined;
      return typeof reference === 'string' && reference.length <= 64 && reference === id;
    },
  } };
}
/** The owner projects its existing cache only. No raw identity/state is exposed,
 * no ordinary ownPairing/state/default/legacy inference, and no credential store read.
 * Consumers must retain the private receipt through final authorized serialization. */
export function captureOwnPairingForDisplay(options: { receipts: DisplayReceipt[] }): OwnPairingDisplayEvidence {
  const pairing = loadedOwnPairingForDisplay(), observed = pairingDisplayObservation(pairing?.id, pairing?.joinedAt);
  options.receipts.push(observed.receipt);
  return observed.value;
}

/** This machine's own pairing into its network, if it has one. */
export function ownPairing(): PairingRecord | undefined {
  return state().selfPairing;
}

/** A new pairing, joined now, or just after what `removal` ends when this clock is behind that, so it never ends this one. */
function newPairing(removal?: NetworkRemoval): PairingRecord {
  const ended = Date.parse((removal?.pairingId ? removal.joinedAt : removal?.removedAt) ?? '');
  // 8.64e15 is the last time a date can hold.
  return { id: randomUUID(), joinedAt: new Date(Math.max(Date.now(), Math.min(ended + 1, 8.64e15) || 0)).toISOString() };
}

/** This machine's own pairing, made now when it has none: the first machine of a network starts it (#3107). */
export function ensureOwnPairing(): PairingRecord {
  const s = state();
  if (s.selfPairing) return s.selfPairing;
  s.selfPairing = newPairing(s.removals.find((r) => isSelf(r.fingerprint)));
  save(s);
  return s.selfPairing;
}

/**
 * The pairing a device gets when it and this machine pair, whichever side asked (#3107): the
 * one it already has in the network, if it says so and no removal here ends it, so a member
 * pairing with another desktop keeps its pairing; otherwise a new one, made here, once.
 */
export function pairingForJoiner(fingerprint: string, offered: PairingRecord | undefined): PairingRecord {
  const removal = removalOf(fingerprint);
  const held = annexPeers.getPeer(fingerprint);
  // A later pairing of it already known here stands over an older one it offers.
  if (held?.role === 'member' && held.pairingId && offered && laterPairing(pairingOf(held), { pairingId: offered.id, joinedAt: offered.joinedAt })) {
    return { id: held.pairingId, joinedAt: held.pairedAt };
  }
  if (offered && !(removal && endsPairing(removal, { pairingId: offered.id, joinedAt: offered.joinedAt }))) return offered;
  return newPairing(removal);
}

/** Takes this machine's own pairing from a pairing answer (#3107): what the member it paired with says it is. */
export function adoptOwnPairing(pairing: PairingRecord): void {
  const s = state();
  if (s.selfPairing?.id === pairing.id) return;
  s.selfPairing = pairing;
  save(s);
}

function isSelf(fingerprint: string): boolean {
  const self = annexIdentity.getIdentity();
  return !!self && lower(self.fingerprint) === lower(fingerprint);
}

function confirm(s: MembershipState, key: string, by: string): boolean {
  const list = s.confirmations[key] ?? [];
  if (list.some((fp) => lower(fp) === lower(by))) return false;
  s.confirmations[key] = [...list, by];
  if (key.startsWith('join:')) appLog('core:annex', 'info', 'A member acknowledged an Annex Network join', { meta: { fingerprint: key.slice(5), acknowledgedBy: by } });
  return true;
}

/** Notes whether a member still lists a device removed here. Returns whether that changed. */
function noteListed(s: MembershipState, key: string, by: string, listed: boolean): boolean {
  const others = (list: string[] = []) => list.filter((fp) => lower(fp) !== lower(by));
  const still = s.stillOn?.[key] ?? [];
  const done = s.confirmations[key] ?? [];
  if ((others(still).length < still.length) === listed && (others(done).length < done.length) !== listed) return false;
  s.stillOn = { ...s.stillOn, [key]: listed ? [...others(still), by] : others(still) };
  s.confirmations[key] = listed ? others(done) : [...others(done), by];
  return true;
}

/** Keep bounded removal traffic without granting an unconfirmed sender authority. */
function deferRemovals(s: MembershipState, sender: AnnexPeer, incoming: NetworkRemoval[]): boolean {
  if (!incoming.length) return false;
  const key = lower(sender.fingerprint);
  const held = s.deferredRemovals?.[key];
  const samePairing = held && held.pairingId === sender.pairingId
    && annexTls.sameCertificateFingerprint(held.certFingerprint, sender.tlsCertificateFingerprint);
  const removals = samePairing ? [...held.removals] : [];
  let changed = !samePairing;
  for (const removal of incoming) {
    const index = removals.findIndex((r) => lower(r.fingerprint) === lower(removal.fingerprint));
    if (index >= 0 && covers(removals[index], removal)) continue;
    if (index >= 0) removals.splice(index, 1);
    removals.push(removal);
    changed = true;
  }
  if (changed) s.deferredRemovals = {
    ...s.deferredRemovals,
    [key]: { certFingerprint: sender.tlsCertificateFingerprint, pairingId: sender.pairingId,
      removals: removals.sort((a, b) => Date.parse(b.removedAt) - Date.parse(a.removedAt)).slice(0, REMOVALS_KEPT) },
  };
  return changed;
}

// ---------------------------------------------------------------------------
// Merging what a member says
// ---------------------------------------------------------------------------

/** Applies a rename made by a member, remembering what the device calls itself. */
function applyRename(peer: AnnexPeer, name: string, at: string, s: MembershipState): void {
  const key = lower(peer.fingerprint);
  s.renamedFrom = { [key]: peer.alias, ...s.renamedFrom };
  s.renamedAt[key] = at;
  annexPeers.addPeer({ ...peer, alias: name });
}

/** The device's own name is shown again. */
function forgetRename(s: MembershipState, fingerprint: string): void {
  if (!s.renamedFrom) return;
  s.renamedFrom = { ...s.renamedFrom };
  delete s.renamedFrom[lower(fingerprint)];
}

/** Adds a member another member vouched for. Returns whether anything changed. */
function addMember(input: NetworkMember, from: string, s: MembershipState): boolean {
  // One spelling of a fingerprint everywhere: the protocol takes either case.
  const member: NetworkMember = { ...input, fingerprint: lower(input.fingerprint) };
  // Until reciprocal confirmation, it may describe itself for reachability, but
  // cannot introduce or update other identities (including phones, which don't
  // have a desktop confirmation channel of their own).
  if (annexPeers.getPeer(from)?.networkPending && lower(from) !== member.fingerprint) return false;
  if (isSelf(member.fingerprint)) return learnSelfPairing(member, s);
  if (refusesNewMember(member.fingerprint, s)) return false;
  if (removedSince(member, s)) return false;
  // A pairing later than the one a kept removal ended makes that removal stale: stop passing it on.
  const stale = removalOf(member.fingerprint, s);
  if (stale && !endsPairing(stale, member)) {
    s.removals = s.removals.filter((r) => r !== stale);
  }
  const saved = savedRowFor(member.fingerprint);
  if (saved.ambiguous) {
    appLog('core:annex', 'warn', 'Ignored a network member saved here under more than one spelling', { meta: { fingerprint: member.fingerprint, from } });
    return !!stale;
  }
  const existing = saved.peer;
  if (existing) {
    // One-to-one pairings keep working as they are until they're paired again.
    if (existing.role !== 'member') return !!stale;
    // A member we know: learn a newer join, and new addresses. Its own hello says where it is now.
    const own = lower(from) === lower(member.fingerprint);
    const knownPorts = hostPortsWithFallback(existing.knownHosts, existing.mainPort, existing.hostPorts);
    // Its announcement cannot replace the local forward needed to reach it.
    const localHosts = (existing.knownHosts ?? []).filter((host) => isPrivateHost(existing, host, knownPorts[lower(host)]) && knownPorts[lower(host)] > 0
      && !(existing.announcedReach?.hosts.some((announced) => lower(announced) === lower(host))
        && existing.announcedReach.port === knownPorts[lower(host)]));
    const hosts = own
      ? [...new Set([...localHosts, ...member.hosts, ...(existing.knownHosts ?? [])])].slice(0, 6)
      : [...new Set([...(existing.knownHosts ?? []), ...member.hosts])].slice(0, 6);
    const port = own ? member.port || existing.mainPort : existing.mainPort || member.port;
    const announcedPorts = hostPortsWithFallback(member.hosts, member.port, undefined);
    const localPorts = Object.fromEntries(localHosts.map((host) => [lower(host), knownPorts[lower(host)]]));
    const hostPorts = own ? { ...knownPorts, ...announcedPorts, ...localPorts } : { ...announcedPorts, ...knownPorts };
    const announcedReach = own || !existing.announcedReach
      ? { hosts: member.hosts.slice(0, 8), ...(member.port && { port: member.port }) }
      : {
        ...existing.announcedReach,
        hosts: member.port === existing.announcedReach.port
          ? [...new Set([...existing.announcedReach.hosts, ...member.hosts])].slice(0, 8)
          : existing.announcedReach.hosts,
      };
    const announcedChanged = !existing.announcedReach || announcedReach.port !== existing.announcedReach.port
      || announcedReach.hosts.join() !== existing.announcedReach.hosts.join();
    // Its pairing moves only with a pairing id (#3107): the one it hadn't learned yet, or a later pairing (paired
    // again). A record without one (a member's own clock, or a desktop's stamp from pairing with it) never moves it.
    const adopt = !!member.pairingId && (!existing.pairingId || laterPairing(member, pairingOf(existing)));
    const joinedAt = adopt ? member.joinedAt : existing.pairedAt;
    const pairingId = adopt ? member.pairingId : existing.pairingId;
    // Its own name counts when it changed there. Every hello repeats it, so an unchanged one keeps a member's rename (D209).
    const renamedFrom = s.renamedFrom?.[member.fingerprint];
    const name = own && member.name !== renamedFrom ? member.name : existing.alias;
    // Even when it chose the name already shown here: from now on that is what it calls itself.
    const renamedItself = own && renamedFrom !== undefined && member.name !== renamedFrom;
    if (renamedItself) forgetRename(s, member.fingerprint);
    const moved = hosts.join() !== (existing.knownHosts ?? []).join() || port !== existing.mainPort
      || hosts.some((host) => hostPorts[host.toLowerCase()] !== knownPorts[host.toLowerCase()]);
    // Network data never replaces a saved member's certificate: only a local pairing changes a pin.
    if (moved || announcedChanged || joinedAt !== existing.pairedAt || pairingId !== existing.pairingId || name !== existing.alias || renamedItself) {
      annexPeers.addPeer({
        ...existing, knownHosts: hosts, hostPorts, announcedReach, pairedAt: joinedAt, alias: name, ...(port && { mainPort: port }),
        ...(pairingId && { pairingId }),
      });
      // Now there's somewhere to reach it (connecting to one already connected does nothing).
      if (moved && (existing.kind ?? 'desktop') === 'desktop' && port && annexSettings.getSettings().enableClient) hooks?.connect(lower(existing.fingerprint));
      return true;
    }
    return !!stale;
  }
  if (!proves(member)) {
    appLog('core:annex', 'warn', 'Ignored a network member whose record does not prove itself', { meta: { fingerprint: member.fingerprint, from } });
    return false;
  }
  // An identity pinned here before keeps that certificate: only a local pairing binds it to another.
  if (knownCertificates.knownCertificatesIncomplete()) {
    appLog('core:annex', 'warn', 'Ignored a network member: the saved device certificates could not be read', { meta: { fingerprint: member.fingerprint, from } });
    return !!stale;
  }
  const known = knownCertificates.knownCertificate(member.fingerprint);
  if (known && !annexTls.sameCertificateFingerprint(known, member.certFingerprint)) {
    appLog('core:annex', 'warn', 'Ignored a network member whose certificate differs from the one pinned here before', { meta: { fingerprint: member.fingerprint, from } });
    return !!stale;
  }
  forgetRename(s, member.fingerprint);
  annexPeers.addPeer({
    fingerprint: lower(member.fingerprint),
    publicKey: member.publicKey,
    alias: member.name,
    icon: member.icon,
    color: member.color,
    pairedAt: member.joinedAt,
    ...(member.pairingId && { pairingId: member.pairingId }),
    lastSeen: '',
    role: 'member',
    kind: member.kind,
    ...(member.kind === 'desktop' && { networkPending: true }),
    addedBy: from,
    tlsCertificateFingerprint: member.certFingerprint,
    tlsCertificatePem: member.certPem,
    knownHosts: member.hosts.slice(0, 6),
    hostPorts: hostPortsWithFallback(member.hosts.slice(0, 6), member.port, undefined),
    announcedReach: { hosts: member.hosts.slice(0, 8), ...(member.port && { port: member.port }) },
    ...(member.port && { mainPort: member.port }),
  });
  appLog('core:annex', 'info', 'A device joined the network through another member', { meta: { fingerprint: member.fingerprint, from, awaitingReciprocalConfirmation: member.kind === 'desktop', pairingId: member.pairingId } });
  if (member.kind === 'desktop' && annexSettings.getSettings().enableClient) hooks?.connect(lower(member.fingerprint));
  return true;
}

/**
 * Whether a removal of `removed` counts when `from` delivers it: the whole rule, in one place.
 * It counts from the device itself, or from a member this computer paired with itself. Pairing
 * here is the only thing that saves this computer's own fingerprint as `addedBy`; a member another
 * device introduced, or one with nothing saved there, doesn't count.
 */
function acceptsRemovalFrom(from: string, removed: string): boolean {
  if (lower(from) === lower(removed)) return true;
  const addedBy = annexPeers.getPeer(from)?.addedBy;
  return typeof addedBy === 'string' && isSelf(addedBy);
}

/**
 * Applies a removal. Returns whether anything changed.
 *
 * `from` is the member that delivered it. A removal carries no author, and members pass on the
 * ones they know, so the check is on the member that delivered it and can't be on who made it:
 * a removal made elsewhere takes effect here once a computer paired here accepts and repeats it.
 */
function applyRemoval(removal: NetworkRemoval, from: string, s: MembershipState): boolean {
  if (isSelf(removal.fingerprint)) return holdLeaveRequest(removal, from, s);
  // Not recorded either: a kept removal is passed on, and blocks the device from joining.
  if (!acceptsRemovalFrom(from, removal.fingerprint)) {
    appLog('core:annex', 'debug', 'Ignored a removal from a member this computer did not pair with', { meta: { fingerprint: removal.fingerprint, from } });
    return false;
  }
  const known = removalOf(removal.fingerprint, s);
  if (known && covers(known, removal)) return false;
  const peer = annexPeers.getPeer(removal.fingerprint);
  // A pairing later than the one it ended stays (#3107): the device was paired again since.
  if (peer && peer.role === 'member' && !endsPairing(removal, pairingOf(peer))) return false;
  // Its row ends below, so its certificate is recorded first. If that can't be written nothing
  // changes, and the removal is applied when heard again.
  if (peer?.role === 'member' && !keepSavedCertificates()) return false;
  s.removals = [...s.removals.filter((r) => lower(r.fingerprint) !== lower(removal.fingerprint)), removal];
  // Only removals this machine made are tracked.
  if (`remove:${lower(removal.fingerprint)}` in s.confirmations) confirm(s, `remove:${lower(removal.fingerprint)}`, from);
  // Only a member is removed by another member's word; a one-to-one pairing stays.
  if (peer?.role === 'member') {
    s.removedNames[lower(removal.fingerprint)] = peer.alias;
    s.removedKinds = { ...(s.removedKinds ?? {}), [lower(removal.fingerprint)]: peer.kind ?? 'desktop' };
    // Saved before it's ended, so what it's told on the way out (a phone's last view) has the removal.
    save(s);
    appLog('core:annex', 'info', 'A device was removed from the network by another member', { meta: { fingerprint: removal.fingerprint, from } });
    hooks?.endDevice(removal.fingerprint);
  }
  return true;
}

/** Whether this machine's own pairing is a later one than a removal of it ends. */
function pairedSince(removal: NetworkRemoval, s: MembershipState): boolean {
  const self = s.selfPairing;
  return !!self && !endsPairing(removal, { pairingId: self.id, joinedAt: self.joinedAt });
}

/** A removal of this machine from before it last joined is stale: by its pairing when both name one, else by time. */
function staleForSelf(removal: NetworkRemoval, s: MembershipState): boolean {
  if (pairedSince(removal, s)) return true;
  if (removal.pairingId && s.selfPairing) return false;
  return !!s.selfJoinedAt && Date.parse(removal.removedAt) <= Date.parse(s.selfJoinedAt);
}

/** A saved removal of this computer, or undefined when what was saved isn't one. */
function savedSelfRemoval(value: unknown): NetworkRemoval | undefined {
  const r = value as Partial<NetworkRemoval> | null | undefined;
  return r && typeof r.fingerprint === 'string' && isSelf(r.fingerprint)
    && typeof r.removedAt === 'string' && !Number.isNaN(Date.parse(r.removedAt)) ? r as NetworkRemoval : undefined;
}

/**
 * The request still waiting for an answer: well formed, and about this computer's current pairing.
 * Pairing another device moves `selfJoinedAt` but not that pairing, so the time isn't used here.
 */
function openLeaveRequest(s: MembershipState): HeldLeaveRequest | undefined {
  const held = s.leaveRequest;
  if (!held || typeof held.id !== 'string' || typeof held.from !== 'string') return undefined;
  const removal = savedSelfRemoval(held.removal);
  return removal && !pairedSince(removal, s) ? held : undefined;
}

/**
 * Whether this computer can't take a device as a new member: a removal that ends its own pairing
 * stands, answered with Keep or not. Every way in asks here. Members it has stay as they are. It ends
 * when the person leaves, or a member gives this computer a later pairing.
 */
export function refusesNewMember(fingerprint: string, s: MembershipState = state()): boolean {
  return !!openLeaveRequest(s) && !isSelf(fingerprint) && savedRowFor(fingerprint).peer?.role !== 'member';
}

/** Keeps a removal of this computer for the person here to answer. Returns whether there's a new one to ask about. */
function holdLeaveRequest(removal: NetworkRemoval, from: string, s: MembershipState): boolean {
  if (staleForSelf(removal, s)) return false;
  // Already agreed to, turned down, or being asked about: that covers the pairing it named, whatever the
  // time on this one. Without a pairing on both, only a newer removal asks again.
  for (const answered of [removalOf(removal.fingerprint, s), openLeaveRequest(s)?.removal]) {
    if (!answered) continue;
    const samePairing = !!answered.pairingId && answered.pairingId === removal.pairingId;
    if (samePairing || covers(answered, removal)) return false;
  }
  // With no pairing of its own known, it's the one this removal ended: pairing again must not make a later one here.
  s.selfPairing ??= { id: removal.pairingId ?? randomUUID(), joinedAt: (removal.pairingId && removal.joinedAt) || removal.removedAt };
  s.leaveRequest = { id: randomUUID(), removal, from, fromName: annexPeers.getPeer(from)?.alias || 'Another device' };
  appLog('core:annex', 'info', 'Asking before leaving the Annex Network at another device\'s request', { meta: { from } });
  return true;
}

/** The person here agreed: this machine stops being a member of every member it knew. */
function leaveNetwork(from: string, s: MembershipState): void {
  appLog('core:annex', 'warn', 'This computer left its Annex Network', { meta: { from } });
  // Ending its pairings here is leaving, not removing anyone: nothing is recorded or told to the others.
  // Otherwise a member that hadn't heard of this machine's removal yet would be told to remove itself.
  leaving = true;
  try {
    for (const peer of memberPeers()) hooks?.endDevice(peer.fingerprint);
  } finally {
    leaving = false;
  }
  // Its pairing ended with it: pairing again makes a new one (#3107). Cleared on the state the caller saves.
  delete s.selfPairing;
  delete s.deferredRemovals;
}

/** While this machine leaves the network: the pairings it ends are its own, not removals to announce. */
let leaving = false;

function onMessage(from: string, message: NetworkMessage): void {
  if (!annexSettings.networkEnabled()) return;
  // Only members speak for the network. One-to-one pairings are heard, not followed.
  const sender = annexPeers.getPeer(from);
  if (sender?.role !== 'member') return;
  const s = state();
  // A member that removed itself has no say in the rest of its message.
  const senderLeft = () => annexPeers.getPeer(from)?.role !== 'member';
  let changed = false;
  let confirmed = false;
  let becameConfirmed = false;

  // A vouch pins the desktop for membership exchange only. Its own authenticated
  // view must contain this identity, certificate and pairing before control is allowed.
  // A phone can be between step 2 and step 3 of joining, or never finish step 3.
  if (sender.networkPending) {
    const self = networkChannel.localMember();
    const ours = self && message.type === 'members'
      ? message.members.find((m) => lower(m.fingerprint) === lower(self.fingerprint)) : undefined;
    // Joining through a phone on a desktop that removed us makes a new pairing
    // there. Its pinned, authenticated confirmation is how we learn that later
    // epoch; demanding our old one here would keep both sides pending forever.
    const newer = self && ours?.pairingId && laterPairing(ours, self);
    if (!self || !ours || !annexTls.sameCertificateFingerprint(ours.certFingerprint, self.certFingerprint)
      || (self.pairingId && !newer && (ours.pairingId !== self.pairingId || ours.joinedAt !== self.joinedAt))) {
      if (message.type === 'members') appLog('core:annex', 'info', 'A desktop has not confirmed reciprocal Annex Network membership', {
        meta: { fingerprint: from, reason: !ours ? 'unknown' : 'epoch-mismatch', pairingId: self?.pairingId, reportedPairingId: ours?.pairingId },
      });
      // No other mutation authority until confirmation. Keep removals for later,
      // including a removal of this computer; a pending sender cannot evict us.
      const deferred = deferRemovals(s, sender, message.type === 'members' ? message.removals
        : message.type === 'member-removed' ? [message.removal] : []);
      const own = message.type === 'hello' || message.type === 'member-joined' ? message.member
        : message.type === 'members' ? message.members.find((m) => lower(m.fingerprint) === lower(from)) : undefined;
      if (own) changed = addMember(own, from, s);
      if (changed || deferred) save(s);
      if (changed) sendView();
      return;
    } else {
      if (newer) {
        s.selfPairing = { id: ours.pairingId!, joinedAt: ours.joinedAt };
        appLog('core:annex', 'info', 'Learned a later self pairing from reciprocal Annex Network confirmation', {
          meta: { from, previousPairingId: self.pairingId, pairingId: ours.pairingId },
        });
      }
      annexPeers.addPeer({ ...sender, networkPending: undefined });
      appLog('core:annex', 'info', 'A desktop confirmed reciprocal Annex Network membership', {
        meta: { fingerprint: from, selfFingerprint: self.fingerprint, pairingId: ours.pairingId },
      });
      changed = true;
      becameConfirmed = true;
    }
  }

  const deferred = s.deferredRemovals?.[lower(from)];
  if (deferred) {
    s.deferredRemovals = { ...s.deferredRemovals };
    delete s.deferredRemovals[lower(from)];
    changed = true;
    const current = annexPeers.getPeer(from);
    // The confirming view may itself announce a new sender epoch or pin. Its
    // ordinary members merge runs below, so the stored peer alone is too old
    // to authorize replay. Every sender record in the message must agree too,
    // including when the view repeats the sender with different epochs/pins.
    const sameAnnouncedSender = message.type !== 'members' || message.members.every((member) =>
      lower(member.fingerprint) !== lower(from) || (deferred.pairingId === member.pairingId
        && annexTls.sameCertificateFingerprint(deferred.certFingerprint, member.certFingerprint)));
    if (current && deferred.pairingId === current.pairingId
      && annexTls.sameCertificateFingerprint(deferred.certFingerprint, current.tlsCertificateFingerprint)
      && sameAnnouncedSender) {
      for (const removal of deferred.removals) changed = applyRemoval(removal, from, s) || changed;
      if (senderLeft()) { save(s); sendView(); return; }
    }
  }

  switch (message.type) {
    case 'hello':
    case 'member-joined':
      changed = addMember(message.member, from, s) || changed;
      break;
    case 'member-removed':
      if (applyRemoval(message.removal, from, s)) changed = true;
      // Nothing changed here, so no new view goes out: show the member that asked what's listed here.
      else if (!isSelf(message.removal.fingerprint)) sendView(from);
      break;
    case 'members': {
      for (const removal of message.removals) changed = applyRemoval(removal, from, s) || changed;
      if (senderLeft()) { save(s); sendView(); return; }
      // This computer's own record first: a later pairing in it lets this computer take the new members beside it.
      for (const member of [...message.members].sort((a, b) => Number(isSelf(b.fingerprint)) - Number(isSelf(a.fingerprint)))) changed = addMember(member, from, s) || changed;
      // What this sender's view shows is confirmed by it.
      const theirs = new Map(message.members.map((m) => [lower(m.fingerprint), m]));
      // Only joins and removals this machine made are tracked.
      for (const peer of memberPeers()) {
        const key = `join:${lower(peer.fingerprint)}`;
        const seen = theirs.get(lower(peer.fingerprint));
        if (key in s.confirmations && seen && seen.pairingId === peer.pairingId
          && annexTls.sameCertificateFingerprint(seen.certFingerprint, peer.tlsCertificateFingerprint)) confirmed = confirm(s, key, from) || confirmed;
      }
      for (const removal of message.removals) {
        const ours = removalOf(removal.fingerprint, s);
        // Theirs confirms ours when it ends the same pairing or a later one (#3107).
        if (ours && `remove:${lower(removal.fingerprint)}` in s.confirmations && covers(removal, ours)) {
          confirmed = confirm(s, `remove:${lower(removal.fingerprint)}`, from) || confirmed;
        }
      }
      // A member that doesn't take a removal from here records nothing, so what it lists decides too.
      // Only a view that lists this computer counts: a device that isn't in a network with it shows only itself.
      if (message.members.some((m) => isSelf(m.fingerprint))) {
        for (const ours of s.removals) {
          const key = `remove:${lower(ours.fingerprint)}`;
          if (!(key in s.confirmations)) continue;
          const seen = theirs.get(lower(ours.fingerprint));
          confirmed = noteListed(s, key, from, !!seen && endsPairing(ours, seen)) || confirmed;
        }
      }
      break;
    }
    case 'member-renamed': {
      const peer = annexPeers.getPeer(message.fingerprint);
      const last = s.renamedAt[lower(message.fingerprint)];
      if (peer?.role === 'member' && (!last || Date.parse(message.at) > Date.parse(last)) && peer.alias !== message.name) {
        applyRename(peer, message.name, message.at, s);
        changed = true;
      }
      break;
    }
  }
  if (changed || confirmed) save(s);
  if (changed) sendView();
  if (becameConfirmed && annexPeers.getPeer(from)?.role === 'member' && annexSettings.getSettings().enableClient) hooks?.connect(lower(from));
}

export interface VouchResult {
  /** Fingerprints added as members. */
  added: string[];
  /** Records not added, each with why: already a member, paired one-to-one here, this machine, or a record that doesn't hold together. */
  skipped: Array<{ fingerprint: string; reason: 'member' | 'one-to-one' | 'self' | 'invalid' }>;
  /** Nothing was added: this computer takes no new members now (`refusesNewMember`). */
  refused?: true;
}

/**
 * A phone that's a member vouches for devices (#3062): the network's members,
 * sent to a desktop it just paired, or that desktop, sent to a member. A person
 * is joining them now, through the phone, so it counts as a fresh join, as a
 * pairing does: any earlier removal of them is stale. Each is otherwise added as
 * if a member had said so.
 */
export function vouchFromPhone(phone: string, members: NetworkMember[]): VouchResult {
  const result: VouchResult = { added: [], skipped: [] };
  if (!annexSettings.networkEnabled()) return result;
  const sender = annexPeers.getPeer(phone);
  if (sender?.role !== 'member' || sender.kind !== 'phone') return result;
  const s = state();
  // One saved here, such as one paired one-to-one, isn't new: it's skipped below with its reason.
  if (members.some((m) => !annexPeers.getPeer(lower(m.fingerprint)) && refusesNewMember(m.fingerprint, s))) return { ...result, refused: true };
  const now = new Date().toISOString();
  for (const input of members) {
    const fp = lower(input.fingerprint);
    const existing = annexPeers.getPeer(fp);
    const reason = isSelf(fp) ? 'self' : existing ? (existing.role === 'member' ? 'member' : 'one-to-one') : proves(input) ? null : 'invalid';
    if (reason) { result.skipped.push({ fingerprint: fp, reason }); continue; }
    // It keeps the pairing it has in the network; one a removal here ended (or none) is a new pairing, made here (#3107).
    const removal = removalOf(fp, s);
    const keeps = input.pairingId && !(removal && endsPairing(removal, input));
    s.removals = s.removals.filter((r) => lower(r.fingerprint) !== fp);
    const pairing = newPairing(removal);
    if (addMember(keeps ? input : { ...input, joinedAt: pairing.joinedAt, pairingId: pairing.id }, phone, s)) {
      result.added.push(fp);
      s.confirmations[`join:${fp}`] = [];
    }
  }
  // Joining through the phone counts as this machine joining too: an old removal of it is stale.
  if (result.added.length > 0) {
    s.selfJoinedAt = now;
    s.removals = s.removals.filter((r) => !isSelf(r.fingerprint));
  }
  save(s);
  if (result.added.length > 0) sendView();
  return result;
}

// ---------------------------------------------------------------------------
// Local actions
// ---------------------------------------------------------------------------

/** A device just paired here as a member: tell the others (#3061). */
export function noteLocalJoin(fingerprint: string): void {
  const s = state();
  // An explicit pairing starts a new local trust decision; no traffic deferred
  // before it is carried into that relationship, even if the peer keeps its id.
  if (s.deferredRemovals) {
    s.deferredRemovals = { ...s.deferredRemovals };
    delete s.deferredRemovals[lower(fingerprint)];
  }
  // Pairing took the name it gives itself.
  forgetRename(s, fingerprint);
  // A new pairing beats an old removal of the same device.
  s.removals = s.removals.filter((r) => lower(r.fingerprint) !== lower(fingerprint));
  s.confirmations[`join:${lower(fingerprint)}`] = [];
  delete s.confirmations[`remove:${lower(fingerprint)}`];
  // This machine joined (or rejoined) now: any removal of it from before is stale.
  s.selfJoinedAt = new Date().toISOString();
  s.removals = s.removals.filter((r) => !isSelf(r.fingerprint));
  save(s);
  sendView();
}

/**
 * Removing a member here: record it, then tell every member, the removed device
 * included, before its connections are cut. Members that are off hear later.
 */
export function noteLocalRemoval(fingerprint: string): void {
  // Every pairing ending here passes through this first: its certificate is recorded durably,
  // whatever its role, or the pairing isn't ended (the caller removes the row only after this).
  if (!keepSavedCertificates()) throw new Error('Could not save the device certificates; the pairing was kept.');
  if (leaving) return;
  const peer = annexPeers.getPeer(fingerprint);
  if (peer?.role !== 'member') return;
  const s = state();
  // Already removed since it joined (by this path a moment ago, or by another member): once is enough.
  const known = removalOf(fingerprint, s);
  if (known && endsPairing(known, pairingOf(peer))) return;
  // Named by the pairing it ends, so a later pairing anywhere is never undone by it (#3107).
  const pairing = pairingOf(peer);
  const removal: NetworkRemoval = {
    fingerprint: lower(fingerprint), removedAt: new Date().toISOString(),
    ...(pairing.pairingId && { pairingId: pairing.pairingId }), joinedAt: pairing.joinedAt,
  };
  s.removals = [...s.removals.filter((r) => lower(r.fingerprint) !== lower(fingerprint)), removal];
  s.confirmations[`remove:${lower(fingerprint)}`] = [];
  if (s.stillOn) s.stillOn = { ...s.stillOn, [`remove:${lower(fingerprint)}`]: [] };
  s.removedNames[lower(fingerprint)] = peer.alias;
  s.removedKinds = { ...(s.removedKinds ?? {}), [lower(fingerprint)]: peer.kind ?? 'desktop' };
  delete s.confirmations[`join:${lower(fingerprint)}`];
  save(s);
  // Every member, the removed one included (it's still a member until its connections are cut).
  networkChannel.broadcast({ v: NETWORK_PROTOCOL_VERSION, type: 'member-removed', removal }, toMembers());
  sendView();
}

/** A request answered with Leave whose answer isn't on disk: still shown, though its members are gone. */
let unsavedLeave: string | undefined;

/** The removal of this computer that stands, if there is one: also after Keep and with no members left, so the person can always leave. */
export function leaveRequest(): AnnexLeaveRequest | null {
  const held = openLeaveRequest(state());
  if (!held) return null;
  return { id: held.id, from: held.fromName, ...(held.id === unsavedLeave ? { ended: true as const } : held.kept && { kept: true as const }) };
}

/**
 * The person here answers: leave the network, or keep this computer in it. False when that
 * request isn't the one that stands any more. Only this ever acts on a removal of this computer.
 * Settles once the answer is on disk. If it can't be saved it throws and the request waits again;
 * after Leave the pairings have ended by then, and any answer to it only saves that.
 */
export async function answerLeaveRequest(id: string, leave: boolean): Promise<boolean> {
  const s = state();
  const held = openLeaveRequest(s);
  if (!held || held.id !== id) return false;
  const leaves = leave || id === unsavedLeave;
  if (leaves) {
    // Every member's row ends: their certificates are recorded first, or nothing changes and the request stays.
    if (!keepSavedCertificates()) throw new Error('Could not save the device certificates; this computer is still in the network.');
    s.removals = [...s.removals.filter((r) => !isSelf(r.fingerprint)), held.removal];
    delete s.leaveRequest;
    leaveNetwork(held.from, s);
  } else {
    s.leaveRequest = { ...held, kept: true };
    appLog('core:annex', 'info', 'Kept this computer in its Annex Network', { meta: { from: held.from } });
  }
  try {
    await write(s);
  } catch (err) {
    logFailure('core:annex', 'Could not save the answer about leaving the Annex Network', err);
    const now = state();
    if (!now.leaveRequest || now.leaveRequest.id === id) now.leaveRequest = held;
    unsavedLeave = leaves ? held.id : undefined;
    save(now);
    throw new Error('Could not save the answer.');
  }
  unsavedLeave = undefined;
  return true;
}

/** Renames a member everywhere. */
export function renameMember(fingerprint: string, name: string): boolean {
  const peer = annexPeers.getPeer(fingerprint);
  const trimmed = normalizeAnnexDeviceName(name);
  if (peer?.role !== 'member' || !trimmed) return false;
  const at = new Date().toISOString();
  const s = state();
  applyRename(peer, trimmed, at, s);
  save(s);
  networkChannel.broadcast({ v: NETWORK_PROTOCOL_VERSION, type: 'member-renamed', fingerprint: peer.fingerprint, name: trimmed, at }, toMembers());
  return true;
}

// ---------------------------------------------------------------------------
// Where joins and removals are confirmed (for Settings, #3067)
// ---------------------------------------------------------------------------

export interface NetworkConfirmation {
  fingerprint: string;
  /** Its name, for a removed device that's no longer in the peer list. */
  name?: string;
  /** Its kind, for a removed device. */
  kind?: 'desktop' | 'phone';
  /** Members whose view shows it. */
  confirmedBy: string[];
  /** Members it hasn't reached yet (they may be off). */
  waitingOn: string[];
  /** For a removal: members that still list the device, so it has to be removed there too. Absent when there are none. */
  stillOn?: string[];
}

function confirmationFor(key: string, subject: string, s: MembershipState): NetworkConfirmation {
  const confirmedBy = (s.confirmations[key] ?? []).filter((fp) => lower(fp) !== lower(subject));
  // Phones never open the membership channel, so they can't confirm: only computers are waited on.
  const open = memberPeers()
    .filter((p) => p.kind !== 'phone')
    .map((p) => p.fingerprint)
    .filter((fp) => lower(fp) !== lower(subject) && !confirmedBy.some((c) => lower(c) === lower(fp)));
  const lists = (fp: string) => (s.stillOn?.[key] ?? []).some((c) => lower(c) === lower(fp));
  const stillOn = open.filter(lists);
  return { fingerprint: subject, confirmedBy, waitingOn: open.filter((fp) => !lists(fp)), ...(stillOn.length > 0 && { stillOn }) };
}

/** A join's confirmations, or null when it isn't one this machine tracks. */
export function joinConfirmation(fingerprint: string): NetworkConfirmation | null {
  const s = state();
  const key = `join:${lower(fingerprint)}`;
  return key in s.confirmations ? confirmationFor(key, fingerprint, s) : null;
}

/** Removals made on this machine that aren't done on every member yet (ones heard from others aren't tracked here). */
export function pendingRemovals(): NetworkConfirmation[] {
  const s = state();
  return s.removals
    .filter((r) => `remove:${lower(r.fingerprint)}` in s.confirmations)
    .map((r) => ({ ...confirmationFor(`remove:${lower(r.fingerprint)}`, r.fingerprint, s), name: s.removedNames[lower(r.fingerprint)], kind: s.removedKinds?.[lower(r.fingerprint)] }))
    .filter((c) => c.waitingOn.length > 0 || !!c.stillOn);
}

/** Test helper. */
export function resetMembershipForTests(): void {
  unsubscribe?.();
  unsubscribe = null;
  hooks = null;
  unsavedLeave = undefined;
  store.save({ ...EMPTY });
  knownCertificates.resetKnownCertificatesForTests(knownCertificates.memoryKnownCertificatesForTests());
}
