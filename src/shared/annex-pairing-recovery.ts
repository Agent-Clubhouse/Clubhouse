/** Human-only pairing recovery. These contracts confer no transport authority. */
export const PAIRING_RECOVERY_UNDELIVERED = "The recovery code wasn't delivered. Open recovery again to get a new one.";
export type PairingRecoveryAction = 'show-code' | 'allow-pairing';
export interface PairingRecoveryRequest { version: 1; action: PairingRecoveryAction }

/** Contains a short-lived secret. Never include this in status, audit or tool results. */
export interface PairingRecoveryCode {
  version: 1;
  pairingUrl: string;
  pairingHosts: string[];
  port: number;
  expiresAt: number;
}

export type PairingRecoveryResult =
  | { outcome: 'ready'; code: PairingRecoveryCode }
  | { outcome: 'refused'; reason: 'retired' | 'unavailable' | 'paused' }
  | { outcome: 'unconfirmed' };

export type SelfPairingMode = 'session' | 'persistent';
/** Internal disposition; only confirmed revocation may map to legacy revoked:true. */
export type SelfPairingRemovalResult =
  | { outcome: 'revoked'; pairingMode: SelfPairingMode }
  | { outcome: 'refused'; reason: 'retired' | 'unavailable' | 'not-removed' }
  | { outcome: 'unconfirmed'; pairingMode: SelfPairingMode };

export function parsePairingRecoveryRequest(raw: unknown): PairingRecoveryRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).length !== 2 || Object.keys(value).some(key => key !== 'version' && key !== 'action') || value.version !== 1
    || (value.action !== 'show-code' && value.action !== 'allow-pairing')) return null;
  return { version: 1, action: value.action };
}
