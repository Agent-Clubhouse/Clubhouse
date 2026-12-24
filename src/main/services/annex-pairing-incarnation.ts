/** Private persistence metadata. Never an enumerable peer/IPC/wire property. */
import { randomBytes } from 'crypto';
import type { AnnexPeer } from '../../shared/types';

const field = 'savedPairingIncarnation';
const incarnations = new WeakMap<object, string>();
const valid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
export function savedPairingIncarnation(peer: AnnexPeer): string | undefined { return incarnations.get(peer); }
export function copySavedPairing<T extends AnnexPeer>(from: AnnexPeer | undefined, to: T): T {
  const value = from && incarnations.get(from);
  if (value && !incarnations.has(to)) incarnations.set(to, value);
  return to;
}
/** Only explicit accepted saved pairings and atomic legacy migration mint. */
export function freshSavedPairing<T extends AnnexPeer>(peer: T): T {
  const result = { ...peer };
  delete (result as Record<string, unknown>)[field];
  incarnations.set(result, randomBytes(16).toString('hex'));
  return result;
}
/** Called only on parsed private files, before returning records to any consumer. */
export function decodeSavedPairing(peer: AnnexPeer): AnnexPeer {
  const raw = peer as AnnexPeer & Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(raw, field)) {
    const value = raw[field];
    if (!valid(value)) throw new Error('annex_peer_incarnation_invalid');
    delete raw[field];
    incarnations.set(peer, value);
  }
  return peer;
}
/** The sole encoder of the private field, for the private atomic store only. */
export function encodeSavedPairings(rows: AnnexPeer[]): string {
  return JSON.stringify(rows.map(peer => {
    const value = incarnations.get(peer);
    const result = { ...peer } as Record<string, unknown>;
    delete result[field];
    return { ...result, ...(value && { [field]: value }) };
  }), null, 2);
}
/** Saved rows under each identity, whatever the case it was saved in. */
export function rowsByIdentity(rows: readonly AnnexPeer[]): Map<string, AnnexPeer[]> {
  const out = new Map<string, AnnexPeer[]>();
  for (const row of rows) {
    if (typeof row.fingerprint !== 'string') continue;
    const key = row.fingerprint.toLowerCase();
    out.set(key, [...(out.get(key) ?? []), row]);
  }
  return out;
}
