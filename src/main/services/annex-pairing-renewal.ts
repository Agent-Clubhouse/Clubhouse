import { listenerSet } from '../util/listener-set';

/** A newly accepted pairing (#4129): lets per-pairing lifetimes restart without importing the pairing code. */
const listeners = listenerSet<[fingerprint: string]>();

export const onPairingRenewed = listeners.on;

export function notePairingRenewed(fingerprint: string): void {
  listeners.emitToCurrent(fingerprint.toLowerCase());
}
