/**
 * Self-signed certificates for Annex mTLS, on an ECDSA P-256 or RSA-2048 key, written
 * as DER by hand: Node can sign and read X.509 but not write it, and node-forge can do
 * neither for elliptic-curve keys. Only what an Annex certificate has is supported: one
 * subject CN, its validity, and its key.
 */
import { generateKeyPairSync, randomBytes, sign } from 'crypto';

const TAG = { integer: 0x02, bitString: 0x03, octetString: 0x04, null: 0x05, oid: 0x06, utf8: 0x0c, utcTime: 0x17, generalizedTime: 0x18, sequence: 0x30, set: 0x31, version: 0xa0, extensions: 0xa3, boolean: 0x01 } as const;

/** Object identifiers as their DER content bytes. */
const OID = {
  /** 1.2.840.10045.4.3.2 */
  ecdsaWithSha256: Buffer.from('2a8648ce3d040302', 'hex'),
  /** 1.2.840.113549.1.1.11 */
  rsaWithSha256: Buffer.from('2a864886f70d01010b', 'hex'),
  /** 2.5.4.3 */
  commonName: Buffer.from('550403', 'hex'),
  /** 2.5.29.19 */
  basicConstraints: Buffer.from('551d13', 'hex'),
};

/** One DER element: tag, length in its shortest form, content. */
function der(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  const hex = body.length.toString(16);
  const length = Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
  return Buffer.concat([Buffer.from([tag, 0x80 | length.length]), length, body]);
}

export type CertificateKeyType = 'ec-p256' | 'rsa-2048';

/** Whole seconds, UTC. X.509 requires UTCTime, with its two-digit year, from 1950 through 2049, and GeneralizedTime outside that. */
function time(date: Date): Buffer {
  const year = date.getUTCFullYear();
  if (!(year >= 0 && year <= 9999)) throw new RangeError('A certificate date needs a four-digit year');
  const digits = date.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:T]/g, '');
  return year >= 1950 && year < 2050
    ? der(TAG.utcTime, Buffer.from(digits.slice(2), 'latin1'))
    : der(TAG.generalizedTime, Buffer.from(digits, 'latin1'));
}

/**
 * A random 16-byte certificate serial as hex. The first byte is 0x01 to 0x7f,
 * so the DER INTEGER is positive and minimally encoded. A leading 0x00 makes
 * OpenSSL refuse the certificate ("illegal padding"), and X.509 forbids
 * negative serials.
 */
export function randomCertificateSerial(): string {
  const bytes = randomBytes(16);
  bytes[0] = (bytes[0] & 0x7f) || 0x01;
  return bytes.toString('hex');
}

/** An X.509 v3 certificate for a new key, naming `commonName` and signed by that key. Both are PEM. */
export function createSelfSignedCertificate(commonName: string, notBefore: Date, notAfter: Date, keyType: CertificateKeyType): { certPem: string; keyPem: string } {
  const { publicKey, privateKey } = keyType === 'ec-p256'
    ? generateKeyPairSync('ec', { namedCurve: 'prime256v1' }) : generateKeyPairSync('rsa', { modulusLength: 2048 });
  // RSA's identifier has a NULL after it; ECDSA's must not.
  const algorithm = keyType === 'ec-p256'
    ? der(TAG.sequence, der(TAG.oid, OID.ecdsaWithSha256)) : der(TAG.sequence, der(TAG.oid, OID.rsaWithSha256), der(TAG.null));
  const name = der(TAG.sequence, der(TAG.set, der(TAG.sequence, der(TAG.oid, OID.commonName), der(TAG.utf8, Buffer.from(commonName, 'utf8')))));
  // Critical, and a CA: a peer pins this certificate as its own trust root, as it did the RSA ones.
  const basicConstraints = der(TAG.sequence, der(TAG.oid, OID.basicConstraints), der(TAG.boolean, Buffer.from([0xff])),
    der(TAG.octetString, der(TAG.sequence, der(TAG.boolean, Buffer.from([0xff])))));
  const tbs = der(TAG.sequence,
    der(TAG.version, der(TAG.integer, Buffer.from([2]))),
    der(TAG.integer, Buffer.from(randomCertificateSerial(), 'hex')),
    algorithm,
    name,
    der(TAG.sequence, time(notBefore), time(notAfter)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(TAG.extensions, der(TAG.sequence, basicConstraints)));
  const signature = sign('sha256', tbs, privateKey);
  const certificate = der(TAG.sequence, tbs, algorithm, der(TAG.bitString, Buffer.from([0]), signature));
  const lines = certificate.toString('base64').match(/.{1,64}/g)!.join('\n');
  return {
    certPem: `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`,
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  };
}
