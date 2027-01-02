/**
 * Annex V2 mTLS Transport (#861)
 *
 * Generates self-signed X.509 certificates for mutual TLS authentication
 * between Clubhouse instances. Certificates on RSA-2048 and ECDSA P-256 keys are
 * both read and served; see NEW_CERT_KEY_TYPE for what a new one uses. A saved
 * one is always kept, because peers have pinned it.
 * Identity/fingerprinting uses Ed25519.
 *
 * The TLS certificate's CN is set to the instance's Ed25519 fingerprint,
 * binding the TLS identity to the Annex identity.
 *
 * Certificate and key are stored together in annex-tls-cert.json.
 */
import * as tls from 'tls';
import { isIP } from 'net';
import { X509Certificate, createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { annexEphemeralSession } from './annex-network-profile';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import { publishAnnexConfig, readAnnexConfig, type AnnexIdentity } from './annex-identity';
import { readStartupFile } from './annex-startup-files';
import { createSelfSignedCertificate, randomCertificateSerial, type CertificateKeyType } from './annex-self-signed-cert';

export { randomCertificateSerial };

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TlsCertificateInfo {
  /** PEM-encoded certificate */
  certPem: string;
  /** PEM-encoded private key */
  keyPem: string;
  /** When the cert was generated (ISO string) */
  generatedAt: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TLS_CERT_FILENAME = 'annex-tls-cert.json';
/**
 * RSA for one more release. Desktops up to 0.44.0-beta.2 read a peer's certificate
 * with node-forge, which can't read an elliptic-curve key, so they would refuse a
 * new computer that joined their Annex Network with one. This becomes 'ec-p256' in
 * the next release, once the P-256 reader in this one is on people's computers.
 */
const NEW_CERT_KEY_TYPE: CertificateKeyType = 'rsa-2048';
const CERT_VALIDITY_DAYS = 3650; // 10 years
/** How long a TLS session can be resumed. */
const TLS_SESSION_TIMEOUT_SECONDS = 300;

// ---------------------------------------------------------------------------
// Internal state
// ---------------------------------------------------------------------------

let cachedCert: TlsCertificateInfo | null = null;

// ---------------------------------------------------------------------------
// Certificates
// ---------------------------------------------------------------------------

/** True when the TLS layer accepts this certificate and key together. */
function usableCert(cert: TlsCertificateInfo): boolean {
  try {
    tls.createSecureContext({ cert: cert.certPem, key: cert.keyPem });
    // A context takes a key of another type than its certificate's without a word.
    return new X509Certificate(cert.certPem).checkPrivateKey(createPrivateKey(cert.keyPem));
  } catch {
    // telemetry-exempt: persistence logs invalid bundles; startup treats them as unavailable.
    return false;
  }
}

/**
 * The subject CN as Node reads it off a socket (extractPeerFingerprint), for any key type:
 * a string for one, an array for several, undefined for none.
 */
function certificateCommonName(cert: X509Certificate): unknown {
  return (cert.toLegacyObject().subject as { CN?: unknown } | undefined)?.CN;
}

/**
 * Generate a self-signed X.509 certificate.
 * The CN is set to the Ed25519 fingerprint for identity binding.
 */
function generateSelfSignedCert(fingerprint: string, keyType: CertificateKeyType): TlsCertificateInfo {
  const now = new Date();
  const expires = new Date(now);
  expires.setDate(expires.getDate() + CERT_VALIDITY_DAYS);
  // A day early, so a peer whose clock is a little behind still accepts it.
  const notBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  return { ...createSelfSignedCertificate(fingerprint, notBefore, expires, keyType), generatedAt: now.toISOString() };
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

function getCertPath(): string {
  return path.join(app.getPath('userData'), TLS_CERT_FILENAME);
}

function validSavedCert(value: unknown): value is TlsCertificateInfo {
  if (!value || typeof value !== 'object') return false;
  const cert = value as TlsCertificateInfo;
  return typeof cert.certPem === 'string' && typeof cert.keyPem === 'string' && usableCert(cert);
}

function loadCert(): TlsCertificateInfo | null {
  const filePath = getCertPath();
  const primary = readAnnexConfig(filePath, validSavedCert);
  if (primary) return primary;
  const backup = readAnnexConfig(`${filePath}.bak`, validSavedCert);
  if (backup) {
    publishAnnexConfig(filePath, JSON.stringify(backup, null, 2));
    appLog('core:annex', 'warn', 'Recovered Annex TLS certificate and key from last-valid backup');
  }
  return backup;
}

function saveCert(cert: TlsCertificateInfo): void {
  const filePath = getCertPath();
  const prior = readAnnexConfig(filePath, validSavedCert);
  publishAnnexConfig(`${filePath}.bak`, JSON.stringify(prior ?? cert, null, 2), true);
  publishAnnexConfig(filePath, JSON.stringify(cert, null, 2));
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Get or create the TLS certificate for this instance. `keyType` is for one that has to be made: a saved one is used as it is.
 */
export function getOrCreateCert(identity: AnnexIdentity, { keyType = NEW_CERT_KEY_TYPE }: { keyType?: CertificateKeyType } = {}): TlsCertificateInfo {
  const ephemeral = annexEphemeralSession();
  if (cachedCert) return cachedCert;

  if (ephemeral) {
    cachedCert = generateSelfSignedCert(identity.fingerprint, keyType);
    return cachedCert;
  }

  const saved = loadCert();
  if (saved) {
    cachedCert = saved;
    appLog('core:annex', 'info', 'Loaded existing TLS certificate');
    return cachedCert;
  }
  const generated = generateSelfSignedCert(identity.fingerprint, keyType);
  saveCert(generated);
  cachedCert = generated;
  appLog('core:annex', 'info', 'Generated new TLS certificate', {
    meta: { cn: identity.fingerprint },
  });

  return cachedCert;
}

/**
 * Create TLS server options for the Annex main port.
 * The server requests client certs but leaves `rejectUnauthorized` off because
 * the controller verifies the peer fingerprint on the established TLS socket
 * before accepting the connection.
 */
export function createTlsServerOptions(identity: AnnexIdentity): tls.TlsOptions {
  const cert = getOrCreateCert(identity);
  return {
    cert: cert.certPem,
    key: cert.keyPem,
    requestCert: true,
    rejectUnauthorized: false, // mTLS is checked by fingerprint on the active socket
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.3',
    // A returning peer resumes instead of repeating the handshake. The ticket carries its client
    // certificate, and every request and upgrade still checks that against the pairing.
    sessionTimeout: TLS_SESSION_TIMEOUT_SECONDS,
    // In memory only, new at every start, and replaced while the server runs.
    ticketKeys: randomBytes(48),
  };
}


/** Recovery status must never create, repair or rotate a saved credential. */
export interface StartupTlsCredentials<T> { options: T; current(): boolean }
export async function existingTlsServerOptions(identity: AnnexIdentity): Promise<StartupTlsCredentials<tls.TlsOptions> | null> {
  if (annexEphemeralSession()) return null;
  const saved = await readStartupFile('annex-tls-cert.json', 32 * 1024);
  const cert = saved?.value as TlsCertificateInfo | null;
  if (!saved || !cert || typeof cert.certPem !== 'string' || typeof cert.keyPem !== 'string' || !usableCert(cert)) return null;
  try {
    const parsed = new X509Certificate(cert.certPem);
    const cn = certificateCommonName(parsed);
    if (Date.parse(parsed.validFrom) > Date.now() || Date.parse(parsed.validTo) <= Date.now()
      || typeof cn !== 'string' || cn.toLowerCase() !== identity.fingerprint.toLowerCase()) return null;
    return saved.current() ? { options: { cert: cert.certPem, key: cert.keyPem, requestCert: true, rejectUnauthorized: false }, current: saved.current } : null;
  } catch { return null; /* telemetry-exempt: unavailable saved TLS state never triggers recovery. */ }
}

/** Explicit startup probe, also without local credential generation. */
export async function existingPinnedTlsClientOptions(identity: AnnexIdentity, pinned: PinnedCertificate): Promise<StartupTlsCredentials<tls.ConnectionOptions> | null> {
  const own = await existingTlsServerOptions(identity);
  if (!own) return null;
  if (!sameCertificateFingerprint(certificateFingerprint(pinned.certPem), pinned.fingerprint)) throw new Error('startup_pin_mismatch');
  return { options: { cert: own.options.cert, key: own.options.key, ca: [pinned.certPem], rejectUnauthorized: true,
    checkServerIdentity: (_host, peer) => peer?.raw?.length && sameCertificateFingerprint(certificateFingerprint(peer.raw), pinned.fingerprint)
      ? undefined : new Error('startup_pin_mismatch') }, current: own.current };
}

/** A peer's TLS certificate as stored at pairing: the PEM and its SHA-256. */
export interface PinnedCertificate {
  certPem: string;
  fingerprint: string;
}

/** Error code a pinned connection fails with when the server shows another certificate. */
export const PIN_MISMATCH_CODE = 'ERR_ANNEX_PIN_MISMATCH';

/** Same SHA-256, whatever the colons or case. */
export function sameCertificateFingerprint(a: string | undefined, b: string | undefined): boolean {
  const norm = (value: string | undefined) => value?.replace(/[:\s]/g, '').toLowerCase() ?? '';
  const x = norm(a);
  return /^[0-9a-f]{64}$/.test(x) && x === norm(b);
}

/** SHA-256 of a certificate's DER bytes, in the same form as `getCertificateFingerprint`. */
export function certificateFingerprint(cert: string | Buffer): string {
  return new X509Certificate(cert).fingerprint256;
}

/**
 * Whether a certificate names this identity: one subject CN, exactly the
 * canonical (lowercase) identity fingerprint, as generateSelfSignedCert writes
 * it and extractPeerFingerprint reads it back as the caller's identity. The
 * certificate's key is its own (P-256, or RSA from an earlier version), never the Ed25519 identity key. This is
 * a consistency check only, not proof of possession: anyone can mint a
 * certificate with this CN. An unreadable certificate names no one.
 */
export function certificateNamesIdentity(pem: string, fingerprint: string): boolean {
  try {
    return certificateCommonName(new X509Certificate(pem)) === fingerprint.toLowerCase();
  } catch { // telemetry-exempt: an unreadable certificate names no one
    return false;
  }
}

/** PEM for certificate DER bytes, as read off a socket. */
export function certificatePemFromDer(der: Buffer): string {
  return new X509Certificate(der).toString();
}

/**
 * TLS options for every outbound connection to a paired peer. The server must
 * show exactly the pinned certificate, checked by Node during the handshake,
 * before anything is written. Validity dates are enforced too.
 */
export function createPinnedTlsClientOptions(identity: AnnexIdentity, pinned: PinnedCertificate): tls.ConnectionOptions {
  if (!sameCertificateFingerprint(certificateFingerprint(pinned.certPem), pinned.fingerprint)) {
    throw Object.assign(new Error('Stored certificate does not match its fingerprint'), { code: PIN_MISMATCH_CODE });
  }
  const cert = getOrCreateCert(identity);
  return {
    cert: cert.certPem,
    key: cert.keyPem,
    ca: [pinned.certPem],
    rejectUnauthorized: true,
    // The pin replaces hostname checks: addresses are only hints.
    checkServerIdentity: (_host, peer) => (peer?.raw?.length && sameCertificateFingerprint(certificateFingerprint(peer.raw), pinned.fingerprint)
      ? undefined
      : Object.assign(new Error('Peer certificate does not match the pinned certificate'), { code: PIN_MISMATCH_CODE })),
  };
}

const CERT_BINDING_CONTEXT = 'annex-cert-binding/v1';

function certBindingMessage(certDer: Buffer): Buffer {
  return Buffer.concat([Buffer.from(CERT_BINDING_CONTEXT, 'utf8'), createHash('sha256').update(certDer).digest()]);
}

/** Signs this instance's TLS certificate with its identity key, so a peer can tell the two belong together. */
export function signCertBinding(identity: AnnexIdentity): string {
  const der = new X509Certificate(getOrCreateCert(identity).certPem).raw;
  const key = createPrivateKey({ key: Buffer.from(identity.privateKey, 'base64'), format: 'der', type: 'pkcs8' });
  return sign(null, certBindingMessage(der), key).toString('base64');
}

/** Whether `signature` is the identity key's binding for this certificate. */
export function verifyCertBinding(publicKeyBase64: string, certDer: Buffer, signature: unknown): boolean {
  if (typeof signature !== 'string' || !signature) return false;
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyBase64, 'base64'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return verify(null, certBindingMessage(certDer), key, Buffer.from(signature, 'base64'));
  } catch { // telemetry-exempt: a malformed key or signature is a binding that doesn't verify
    return false;
  }
}

/**
 * Reads the certificate a TLS server shows, and sends it nothing. Used only
 * before pairing, to compare with the pairing link or the code in the other
 * computer's Settings. Everything after uses the pinned options.
 */
export function probePeerCertificate(host: string, port: number, timeoutMs = 5000): Promise<PinnedCertificate> {
  return new Promise((resolve, reject) => {
    // Unverified on purpose: the caller compares the result before trusting it.
    const socket = tls.connect({ host, port, rejectUnauthorized: false, ...(isIP(host) ? {} : { servername: host }) });
    const fail = (err: Error) => { socket.destroy(); reject(err); };
    socket.setTimeout(timeoutMs, () => fail(new Error('Timed out reaching that computer')));
    socket.once('error', fail);
    socket.once('secureConnect', () => {
      const raw = socket.getPeerCertificate()?.raw;
      socket.destroy();
      if (!raw?.length) { reject(new Error('That computer showed no certificate')); return; }
      resolve({ certPem: certificatePemFromDer(raw), fingerprint: certificateFingerprint(raw) });
    });
  });
}

/**
 * Checks that `host:port` shows exactly the pinned certificate (#3608): a TLS
 * handshake with the pinned options, then closed. Nothing is written, so a
 * wrong endpoint never sees a request. Rejects with the TLS error (a mismatch
 * has `PIN_MISMATCH_CODE`) or a timeout.
 */
export function verifyPinnedEndpoint(host: string, port: number, options: tls.ConnectionOptions, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ ...options, host, port, ...(isIP(host) ? {} : { servername: host }) });
    const fail = (err: Error) => { socket.destroy(); reject(err); };
    socket.setTimeout(timeoutMs, () => fail(Object.assign(new Error('Timed out reaching that address'), { code: 'ETIMEDOUT' })));
    socket.once('error', fail);
    socket.once('secureConnect', () => { socket.destroy(); resolve(); });
  });
}

/** The DER bytes of the certificate the other end of this socket showed. */
export function extractPeerCertificateDer(socket: tls.TLSSocket): Buffer | undefined {
  const raw = socket.getPeerCertificate()?.raw;
  return raw?.length ? raw : undefined;
}

/**
 * Extract the CN (fingerprint) from a peer certificate presented during TLS handshake.
 * Returns null if no cert or CN is not present.
 */
export function extractPeerFingerprint(socket: tls.TLSSocket): string | null {
  const cert = socket.getPeerCertificate();
  if (!cert || !cert.subject) return null;
  const cn = cert.subject.CN;
  if (!cn) return null;
  return Array.isArray(cn) ? cn[0] : cn;
}

/**
 * Delete the persisted TLS certificate file and clear the cache.
 * After this, a new cert will be generated on next getOrCreateCert().
 */
export function deleteCert(): void {
  const ephemeral = annexEphemeralSession();
  cachedCert = null;
  if (ephemeral) return;
  try {
    const certPath = path.join(app.getPath('userData'), TLS_CERT_FILENAME);
    fs.rmSync(`${certPath}.bak`, { force: true });
    fs.unlinkSync(certPath);
    appLog('core:annex', 'info', 'Annex TLS certificate deleted');
  } catch (err) {
    // telemetry-exempt: deletion is best-effort; a missing certificate is expected, unexpected failures are logged.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logFailure('core:annex', 'Failed to delete Annex TLS certificate', err);
    }
  }
}

/**
 * Reset cached cert (for testing only).
 */
export function resetForTests(): void {
  cachedCert = null;
}

/** Fingerprint of an already loaded/generated cert. Never provisions identity. */
export function getCertificateFingerprint(): string | undefined {
  if (!cachedCert) return undefined;
  return new X509Certificate(cachedCert.certPem).fingerprint256;
}

/** Hash actual certificate bytes, never the self-asserted subject CN. */
export function extractPeerCertificateFingerprint(socket: tls.TLSSocket): string | undefined {
  const raw = socket.getPeerCertificate()?.raw;
  return raw?.length ? new X509Certificate(raw).fingerprint256 : undefined;
}
