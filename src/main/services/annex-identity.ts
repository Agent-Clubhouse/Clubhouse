import type { DisplayReceipt, DisplayValue } from './display-settings';
/**
 * Annex V2 Identity System (#859)
 *
 * Generates and persists a per-instance Ed25519 keypair for cryptographic
 * identity. The keypair is created lazily on first Annex enable and stored
 * in the userData directory. The fingerprint is a deterministic SHA-256 hash
 * of the public key, displayed as a colon-separated hex string.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { annexEphemeralSession } from './annex-network-profile';
import { appLog } from './log-service';
import { renameSyncWithRetry } from './atomic-rename-retry';
import { readStateFileSync, readStateFileWithBackupSync, writeStateFileWithBackupSync } from '../util/state-file-backup';
import type { StateFileRead } from '../util/state-file-backup';
import { recordIdentityRegenerated } from '../telemetry/annex-telemetry';

/** Set when deleteIdentity removed a real identity, so the next one counts as a regeneration. */
let identityWasReset = false;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AnnexIdentity {
  /** Base64-encoded Ed25519 public key (DER/SPKI) */
  publicKey: string;
  /** Base64-encoded Ed25519 private key (DER/PKCS8) */
  privateKey: string;
  /** SHA-256 fingerprint of the public key, colon-separated hex */
  fingerprint: string;
  /** ISO timestamp of keypair creation */
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const IDENTITY_FILENAME = 'annex-identity.json';

// ---------------------------------------------------------------------------
// Internal state
// ---------------------------------------------------------------------------

let cachedIdentity: AnnexIdentity | null = null;
/** Observational only: actual producer path/profile for cache-only display association. */
let displayIdentityOrigin: string | undefined;
let displayIdentityGeneration = Symbol();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getIdentityPath(): string {
  return path.join(app.getPath('userData'), IDENTITY_FILENAME);
}

/**
 * Compute a colon-separated SHA-256 fingerprint from a base64-encoded public key.
 */
export function computeFingerprint(publicKeyBase64: string): string {
  const hash = crypto.createHash('sha256').update(Buffer.from(publicKeyBase64, 'base64')).digest('hex');
  // Format as XX:XX:XX:... (first 32 hex chars = 16 bytes)
  return hash.slice(0, 32).match(/.{2}/g)!.join(':');
}

/**
 * Generate a new Ed25519 keypair and return an AnnexIdentity.
 */
function generateIdentity(): AnnexIdentity {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });

  const publicKeyBase64 = publicKey.toString('base64');
  const privateKeyBase64 = privateKey.toString('base64');
  const fingerprint = computeFingerprint(publicKeyBase64);

  return {
    publicKey: publicKeyBase64,
    privateKey: privateKeyBase64,
    fingerprint,
    createdAt: new Date().toISOString(),
  };
}

/** Publish a complete Annex JSON bundle, preserving the destination's mode on replace.
 * The backup is committed before the primary; recovery never rotates corrupt bytes
 * over that last-valid copy. Shared with the TLS bundle (cert and key together).
 */
export function publishAnnexConfig(filePath: string, body: string, requireDirectorySync = false): void {
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`;
  let created = false;
  try {
    const mode = fs.existsSync(filePath) ? fs.statSync(filePath).mode & 0o777 : 0o600;
    const fd = fs.openSync(tmp, 'wx', mode);
    created = true;
    try {
      fs.writeFileSync(fd, body, 'utf-8');
      // Preserve existing permissions, including when umask is more restrictive.
      if (process.platform !== 'win32') fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameSyncWithRetry(tmp, filePath);
    created = false;
  } finally {
    if (created) {
      try { fs.unlinkSync(tmp); }
      catch (error) {
        // telemetry-exempt: best-effort cleanup; the publication error still propagates.
        appLog('core:annex', 'warn', 'Failed to clean up Annex temporary file', { meta: { filePath: tmp, error: String(error) } });
      }
    }
  }
  syncAnnexDirectory(filePath, requireDirectorySync);
}

function syncAnnexDirectory(filePath: string, requireDirectorySync: boolean): void {
  // Rename committed the bytes. A directory-sync error must not make callers
  // believe the old value is still live; report reduced crash durability instead.
  if (process.platform !== 'win32') {
    try {
      const fd = fs.openSync(path.dirname(filePath), 'r');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch (error) {
      if (requireDirectorySync && !['EINVAL', 'ENOTSUP', 'ENOSYS', 'EBADF'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      // telemetry-exempt: publication succeeded; report directory durability failure without cache rollback.
      appLog('core:annex', 'warn', 'Failed to sync Annex configuration directory', { meta: { filePath, error: String(error) } });
    }
  }
}

function annexConfigParser<T>(filePath: string, valid: (value: unknown) => value is T): (raw: string) => T {
  return (raw) => {
    const parsed: unknown = JSON.parse(raw);
    if (valid(parsed)) return parsed;
    appLog('core:annex', 'warn', 'Annex configuration is invalid', { meta: { filePath } });
    throw new InvalidAnnexConfig();
  };
}

class InvalidAnnexConfig extends Error {}

function reportAnnexRead<T>(filePath: string, result: StateFileRead<T>): T | null {
  if (result.state === 'good') return result.value;
  // telemetry-exempt: missing is normal and schema failures already have a warning.
  if (result.state !== 'missing' && !(result.error instanceof InvalidAnnexConfig)) {
    appLog('core:annex', 'error', 'Annex configuration is corrupted or unreadable', { meta: { filePath, error: String(result.error) } });
  }
  return null;
}

export function readAnnexConfig<T>(filePath: string, valid: (value: unknown) => value is T): T | null {
  return reportAnnexRead(filePath, readStateFileSync(filePath, { parse: annexConfigParser(filePath, valid) }));
}

function saveIdentity(identity: AnnexIdentity): void {
  const filePath = getIdentityPath();
  const backupPath = `${filePath}.bak`;
  const prior = readAnnexConfig(filePath, isValidAnnexIdentity);
  // Never replace a valid backup with corrupt primary bytes or a fresh identity.
  const preserve = !prior && readAnnexConfig(backupPath, isValidAnnexIdentity);
  const mode = (file: string): number => fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600;
  const primaryMode = mode(filePath);
  const backupMode = mode(backupPath);
  const published = (file: string, permissions: number, requireDirectorySync: boolean): void => {
    // The shared writer creates private files without chmod; restore exact bits
    // when a restrictive umask removed owner permissions at creation.
    if (process.platform !== 'win32') fs.chmodSync(file, permissions);
    syncAnnexDirectory(file, requireDirectorySync);
  };
  writeStateFileWithBackupSync(filePath, JSON.stringify(identity, null, 2), {
    backupPath,
    backup: preserve ? { kind: 'preserve' } : { kind: 'body', body: JSON.stringify(prior ?? identity, null, 2) },
    mode: primaryMode,
    backupMode,
    backupOptions: { onRenamed: () => published(backupPath, backupMode, true) },
    // Primary publication remains successful even when directory fsync fails.
    options: { onRenamed: () => published(filePath, primaryMode, false) },
  });
  recordDisplayIdentityOrigin(boundedIdentityOrigin('disk', filePath));
}

function isValidAnnexIdentity(value: unknown): value is AnnexIdentity {
  if (!value || typeof value !== 'object') return false;

  const identity = value as Record<string, unknown>;
  if (!(typeof identity.publicKey === 'string'
    && typeof identity.privateKey === 'string'
    && typeof identity.fingerprint === 'string'
    && typeof identity.createdAt === 'string')) return false;
  try {
    const key = crypto.createPrivateKey({ key: Buffer.from(identity.privateKey, 'base64'), format: 'der', type: 'pkcs8' });
    const publicKey = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
    return key.asymmetricKeyType === 'ed25519' && publicKey === identity.publicKey
      && computeFingerprint(publicKey) === identity.fingerprint;
  } catch {
    // telemetry-exempt: invalid stored key material is logged by readAnnexConfig.
    return false;
  }
}

/** Restore the exact saved identity before making it visible to caches. */
function loadIdentity(): { status: 'missing' | 'corrupt' | 'valid'; identity: AnnexIdentity | null } {
  const filePath = getIdentityPath();
  const backupPath = `${filePath}.bak`;
  const result = readStateFileWithBackupSync(filePath, {
    backupPath,
    primary: { parse: annexConfigParser(filePath, isValidAnnexIdentity) },
    backup: { parse: annexConfigParser(backupPath, isValidAnnexIdentity) },
  });
  let identity = reportAnnexRead(filePath, result.primary);
  if (result.backup) {
    identity = reportAnnexRead(backupPath, result.backup);
    if (identity) {
      publishAnnexConfig(filePath, JSON.stringify(identity, null, 2));
      appLog('core:annex', 'warn', 'Recovered Annex identity from last-valid backup');
    }
  }
  if (identity) {
    recordDisplayIdentityOrigin(boundedIdentityOrigin('disk', filePath));
    return { status: 'valid', identity };
  }
  return { status: fs.existsSync(filePath) || fs.existsSync(`${filePath}.bak`) ? 'corrupt' : 'missing', identity: null };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Get or create the Annex identity for this instance.
 *
 * On first call, generates an Ed25519 keypair and persists it to disk.
 * Subsequent calls return the cached identity.
 */
export function getOrCreateIdentity(): AnnexIdentity {
  const ephemeral = annexEphemeralSession();
  if (cachedIdentity) return cachedIdentity;

  if (ephemeral) {
    cachedIdentity = generateIdentity();
    recordDisplayIdentityOrigin(currentIdentityDisplayOrigin());
    return cachedIdentity;
  }

  const loadResult = loadIdentity();
  if (loadResult.status === 'valid' && loadResult.identity) {
    cachedIdentity = loadResult.identity;
    appLog('core:annex', 'info', 'Loaded existing Annex identity', {
      meta: { fingerprint: cachedIdentity.fingerprint },
    });
    return cachedIdentity;
  }

  const generated = generateIdentity();
  saveIdentity(generated);
  cachedIdentity = generated;

  // Report regeneration only after the replacement has actually committed.
  if (loadResult.status === 'corrupt') {
    appLog('core:annex', 'error', 'Your device identity was reset - re-pair your devices');
    recordIdentityRegenerated('corrupt');
  } else if (identityWasReset) {
    recordIdentityRegenerated('reset');
  }
  identityWasReset = false;

  appLog('core:annex', 'info', 'Generated new Annex identity', {
    meta: { fingerprint: cachedIdentity.fingerprint },
  });

  return cachedIdentity;
}

/**
 * Get the current identity without creating one. Returns null if no identity
 * has been generated yet.
 */
export function getIdentity(): AnnexIdentity | null {
  if (annexEphemeralSession()) return cachedIdentity;
  if (cachedIdentity) return cachedIdentity;

  const loadResult = loadIdentity();
  cachedIdentity = loadResult.status === 'valid' ? loadResult.identity : null;
  return cachedIdentity;
}

/**
 * Get the public identity info (safe to share over the network).
 * Returns null if no identity exists.
 */
/** Status reads must never load or create identity material. */
export function peekStatusFingerprint(): string | null { return cachedIdentity?.fingerprint ?? null; }

export function getPublicIdentity(): { publicKey: string; fingerprint: string } | null {
  const identity = getIdentity();
  if (!identity) return null;
  return { publicKey: identity.publicKey, fingerprint: identity.fingerprint };
}

/**
 * Delete the persisted identity file and clear the cache.
 * After this, a new identity will be generated on next getOrCreateIdentity().
 */
export function deleteIdentity(): void {
  const ephemeral = annexEphemeralSession();
  cachedIdentity = null;
  recordDisplayIdentityOrigin(undefined);
  if (ephemeral) return;
  try {
    fs.rmSync(`${getIdentityPath()}.bak`, { force: true });
    fs.unlinkSync(getIdentityPath());
    identityWasReset = true;
    appLog('core:annex', 'info', 'Annex identity deleted');
  } catch {
    // telemetry-exempt: deletion is best-effort; a missing identity is expected.
  }
}

/**
 * Reset cached identity (for testing only).
 */
export function resetForTests(): void {
  cachedIdentity = null;
  recordDisplayIdentityOrigin(undefined);
  identityWasReset = false;
}

/** No ordinary getter, IO, initialization, credentials or public fingerprint.
 * This only compares an already-loaded identity observed in this exact profile.
 * A boolean association is display evidence, never transport/pin/auth authority. */
function recordDisplayIdentityOrigin(origin: string | undefined): void {
  displayIdentityOrigin = origin; displayIdentityGeneration = Symbol();
}
function boundedIdentityOrigin(mode: 'disk' | 'ephemeral', file: string): string | undefined {
  return typeof file === 'string' && !!file && file.length <= 4096 ? `${mode}:${file}` : undefined;
}
function currentIdentityDisplayOrigin(): string | undefined {
  // The memory-only session has no identity file and must never look up the profile path.
  if (process.env.CLUBHOUSE_ANNEX_EPHEMERAL === '1') return boundedIdentityOrigin('ephemeral', 'memory');
  try { return boundedIdentityOrigin('disk', getIdentityPath()); }
  catch { /* telemetry-exempt: display-only path lookup is unavailable. */ return undefined; }
}
function loadedDisplayFingerprint(): string | undefined {
  const value = cachedIdentity?.fingerprint;
  return typeof value === 'string' && value.length >= 47 && value.length <= 95 && /^(?:[0-9a-f]{2}:){15,31}[0-9a-f]{2}$/i.test(value) ? value.toLowerCase() : undefined;
}
function identityDisplayReceipt(origin: string | undefined, fingerprint: string | undefined, profile: string | undefined, generation: symbol): DisplayReceipt {
  return { current: () => displayIdentityGeneration === generation && displayIdentityOrigin === origin && loadedDisplayFingerprint() === fingerprint && currentIdentityDisplayOrigin() === profile };
}
export function matchLoadedIdentityForDisplay(candidate: unknown, options: { receipts: DisplayReceipt[] }): DisplayValue<boolean> {
  const inputs = [{ field: 'Loaded host identity association', source: 'host-cache' as const, observedAt: Date.now() }];
  if (typeof candidate !== 'string' || candidate.length < 47 || candidate.length > 95 || !/^(?:[0-9a-f]{2}:){15,31}[0-9a-f]{2}$/i.test(candidate) || !Array.isArray(options?.receipts)) return { state: 'unavailable', reason: 'invalid', inputs };
  const normalized = candidate.toLowerCase(), origin = displayIdentityOrigin, fingerprint = loadedDisplayFingerprint(), profile = currentIdentityDisplayOrigin();
  options.receipts.push(identityDisplayReceipt(origin, fingerprint, profile, displayIdentityGeneration));
  return fingerprint && origin && origin === profile ? { state: 'ok', value: fingerprint === normalized, inputs } : { state: 'unavailable', reason: 'unreadable', inputs };
}
