/** A newly accepted pairing (#4129): lets per-pairing lifetimes restart without importing the pairing code. */
const listeners = new Set<(fingerprint: string) => void>();

export function onPairingRenewed(listener: (fingerprint: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notePairingRenewed(fingerprint: string): void {
  for (const listener of [...listeners]) {
    try { listener(fingerprint.toLowerCase()); } catch { /* telemetry-exempt: one listener failing must not stop the others. */ }
  }
}
