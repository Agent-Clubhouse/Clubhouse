import { randomBytes } from 'crypto';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createSelfSignedCertificate, randomCertificateSerial } from './annex-self-signed-cert';

// Control the rare serial prefixes without replacing key generation or signing.
vi.mock('crypto', async original => {
  const crypto = await original<typeof import('crypto')>();
  return { ...crypto, randomBytes: vi.fn(crypto.randomBytes) };
});

const start = new Date('2026-01-01T00:00:00Z');
const end = new Date('2036-01-01T00:00:00Z');

it.each([
  { type: 'ec-p256', key: { namedCurve: 'prime256v1' }, algorithm: '300a06082a8648ce3d040302' },
  { type: 'rsa-2048', key: { modulusLength: 2048 }, algorithm: '300d06092a864886f70d01010b0500' },
] as const)('issues a self-signed $type trust root with its matching private key', ({ type, key, algorithm }) => {
  const { certPem, keyPem } = createSelfSignedCertificate('Annex ü', start, end, type);
  const cert = new X509Certificate(certPem);
  expect(cert.toString()).toBe(certPem);
  expect(cert.publicKey.asymmetricKeyDetails).toMatchObject(key);
  expect(cert.subject).toBe('CN=Annex ü');
  expect(cert.issuer).toBe(cert.subject);
  expect(cert.ca).toBe(true);
  expect(cert.checkPrivateKey(createPrivateKey(keyPem))).toBe(true);
  expect(cert.verify(cert.publicKey)).toBe(true);
  expect(Date.parse(cert.validFrom)).toBe(start.getTime());
  expect(Date.parse(cert.validTo)).toBe(end.getTime());

  // OpenSSL also accepts noncanonical parameters. Both signature identifiers
  // must include NULL for RSA and omit it for ECDSA.
  const raw = cert.raw.toString('hex');
  expect(raw.match(new RegExp(algorithm, 'g'))).toHaveLength(2);
  expect(raw).toContain('a003020102'); // Explicit v3 version
  expect(raw).toContain('0603551d130101ff'); // basicConstraints marked critical
});

it.each([
  [0x80, '01'], [0xff, '7f'],
] as const)('keeps a positive, minimally encoded 16-byte serial for first byte %i', (first, prefix) => {
  vi.mocked(randomBytes).mockImplementationOnce((size: number) => {
    const bytes = Buffer.alloc(size, 0xab);
    bytes[0] = first;
    return bytes;
  });
  expect(randomCertificateSerial()).toBe(prefix + 'ab'.repeat(15));
});

it.each([
  [127, '0c7f'], [128, '0c8180'],
] as const)('uses the shortest DER length for a %i-byte UTF-8 name', (size, header) => {
  const name = 'a'.repeat(size);
  const cert = new X509Certificate(createSelfSignedCertificate(name, start, end, 'ec-p256').certPem);
  expect(cert.subject).toBe('CN=' + name);
  expect(cert.raw.includes(Buffer.concat([Buffer.from(header, 'hex'), Buffer.from(name)]))).toBe(true);
});

// DER tag and length: 17 0d for UTCTime, 18 0f for GeneralizedTime.
it.each([
  ['0000', '9999', '\x18\x0f00000102030405Z', '\x18\x0f99990102030405Z'],
  ['1949', '1950', '\x18\x0f19490102030405Z', '\x17\x0d500102030405Z'],
  ['2049', '2050', '\x17\x0d490102030405Z', '\x18\x0f20500102030405Z'],
])('encodes whole UTC seconds using the X.509 time tags for %s and %s', (from, to, first, last) => {
  const date = (year: string) => new Date(year + '-01-02T03:04:05.987Z');
  const cert = new X509Certificate(createSelfSignedCertificate('annex', date(from), date(to), 'ec-p256').certPem);
  expect(cert.raw.includes(Buffer.from(first + last, 'latin1'))).toBe(true);
});

it.each(['-000001', '+010000'])('refuses year %s outside four digits', year => {
  const date = new Date(year + '-01-01T00:00:00Z');
  expect(() => createSelfSignedCertificate('annex', start, date, 'ec-p256')).toThrow(RangeError);
});
