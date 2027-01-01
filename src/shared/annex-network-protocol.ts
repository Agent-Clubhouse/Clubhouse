import { isRecord } from './records';
import { closedRecord, listOf, matching, oneOf, optional, text, whole, type Checked } from './shapes';
/**
 * The Annex Network channel (#3060): what one member may tell another about the
 * network, and nothing else.
 *
 * It carries membership only: who is in the network, joins, removals and
 * names. It never carries anything that controls a machine (no agents,
 * terminals, files, settings or permissions). A message that isn't exactly one
 * of these is refused, and the channel is closed.
 *
 * Every message is JSON text with `v` (the protocol version) and `type`.
 */

export const NETWORK_PROTOCOL_VERSION = 1;

/** The WebSocket path on the main TLS port. */
export const NETWORK_CHANNEL_PATH = '/network';

/** Largest message accepted, in bytes. A member list of 64 devices, certificates included, fits. */
export const NETWORK_MESSAGE_MAX_BYTES = 512 * 1024;

/** Most members a list may carry. One person's devices; this is a sanity bound. */
export const NETWORK_MEMBERS_MAX = 64;

/** Close code for a message that isn't membership, or isn't well formed. */
export const NETWORK_CLOSE_NOT_MEMBERSHIP = 4400;
/** Close code for a protocol version this machine doesn't speak. */
export const NETWORK_CLOSE_VERSION = 4426;

const isFingerprint = matching(/^[0-9a-f]{2}(:[0-9a-f]{2}){15,31}$/i);
/** A pairing id: what `randomUUID` makes, or anything as plain and short. */
const isPairingId = matching(/^[A-Za-z0-9-]{8,64}$/);

function isCertPem(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 6000 && value.startsWith('-----BEGIN CERTIFICATE-----');
}

function isTime(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value));
}

/** A device as the network knows it. Addresses are hints; the pinned certificate decides. */
const isMember = closedRecord({
  /** Its identity fingerprint: the first 16 bytes of the SHA-256 of its public key, colon-separated hex. */
  fingerprint: isFingerprint,
  /** Base64 Ed25519 public key (DER/SPKI). The fingerprint must be its hash. */
  publicKey: text(512, 1),
  /** SHA-256 of its TLS certificate, colon-separated hex. */
  certFingerprint: matching(/^[0-9a-f]{2}(:[0-9a-f]{2}){31}$/i),
  /**
   * Its TLS certificate (PEM), so a member that hasn't met it can pin it (#3061).
   * Must hash to `certFingerprint`; a receiver checks that before trusting it.
   */
  certPem: optional(isCertPem),
  name: text(200, 1),
  icon: text(64, 1),
  color: text(64, 1),
  kind: oneOf('desktop', 'phone'),
  /** Where it may be reached (hosts only), best first. */
  hosts: listOf(text(255, 1), 8),
  /** Its main TLS port, when it runs a server. */
  port: optional(whole(1, 65535)),
  /** ISO time it joined, as the member that added it saw it. Set with `pairingId`, and moves only with it. */
  joinedAt: isTime,
  /**
   * The pairing that put it in the network (#3107): made once, by the member
   * that paired it, and carried unchanged by every member. Pairing again makes
   * a new one. Absent on a record a member hasn't learned the id for yet (the
   * desktop it just paired with, until that desktop's view arrives).
   */
  pairingId: optional(isPairingId),
});
export type NetworkMember = Checked<typeof isMember>;

/** A removal, kept so a member that was off learns of it. */
const isRemoval = closedRecord({
  fingerprint: isFingerprint,
  /** ISO time it was removed. */
  removedAt: isTime,
  /**
   * The pairing it ended (#3107). A removal ends that pairing, and any older
   * one, never a later one. Absent when the remover never learned the device's
   * pairing (or in records from before it existed): then it compares by time.
   */
  pairingId: optional(isPairingId),
  /** That pairing's `joinedAt`, to order it against a pairing a member hasn't heard of. */
  joinedAt: optional(isTime),
});
export type NetworkRemoval = Checked<typeof isRemoval>;

const v = oneOf(NETWORK_PROTOCOL_VERSION);
const MESSAGES = {
  /** First message each way: who is speaking. */
  hello: closedRecord({ v, type: oneOf('hello'), member: isMember }),
  /** Everything the sender knows: its members and the removals it has seen. */
  members: closedRecord({ v, type: oneOf('members'), members: listOf(isMember, NETWORK_MEMBERS_MAX), removals: listOf(isRemoval, NETWORK_MEMBERS_MAX * 4) }),
  'member-joined': closedRecord({ v, type: oneOf('member-joined'), member: isMember }),
  'member-removed': closedRecord({ v, type: oneOf('member-removed'), removal: isRemoval }),
  'member-renamed': closedRecord({ v, type: oneOf('member-renamed'), fingerprint: isFingerprint, name: text(200, 1), at: isTime }),
};
export type NetworkMessage = Checked<(typeof MESSAGES)[keyof typeof MESSAGES]>;

export type ParseResult =
  | { ok: true; message: NetworkMessage }
  | { ok: false; reason: 'too-large' | 'not-json' | 'version' | 'not-membership' | 'malformed' };

/** A phone may echo its GET view. Observations are read-only, never membership authority. */
export function phoneMemberRecord<T extends object>(value: T): Omit<T, 'online' | 'self' | 'client'>;
export function phoneMemberRecord(value: unknown): unknown;
export function phoneMemberRecord(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  const { online: _online, self: _self, client: _client, ...record } = value as Record<string, unknown>;
  return record;
}

/**
 * Reads one channel message. Anything that isn't exactly a membership message
 * of this version is refused: unknown types, extra fields, wrong shapes.
 */
export function parseNetworkMessage(raw: string | Buffer): ParseResult {
  const size = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.length;
  if (size > NETWORK_MESSAGE_MAX_BYTES) return { ok: false, reason: 'too-large' };
  let data: unknown;
  try { data = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')); } catch { /* telemetry-exempt: an untrusted message that isn't JSON is refused with a typed parse result. */ return { ok: false, reason: 'not-json' }; }
  if (!isRecord(data)) return { ok: false, reason: 'malformed' };
  const type = data.type as NetworkMessage['type'];
  if (!Object.keys(MESSAGES).includes(type)) return { ok: false, reason: 'not-membership' };
  if (data.v !== NETWORK_PROTOCOL_VERSION) return { ok: false, reason: 'version' };
  return MESSAGES[type](data) ? { ok: true, message: data as NetworkMessage } : { ok: false, reason: 'malformed' };
}
