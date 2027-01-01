import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return { ...actual, chmodSync: vi.fn(actual.chmodSync) };
});

vi.mock('electron', () => {
  let userDataPath = '';
  return {
    app: {
      getPath: (name: string) => {
        if (name === 'userData') return userDataPath;
        return '';
      },
      __setUserDataPath: (p: string) => { userDataPath = p; },
    },
  };
});

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

import { once } from 'events';
import * as https from 'https';
import * as tls from 'tls';
import forge from 'node-forge';
import {
  getOrCreateCert, createTlsServerOptions, createPinnedTlsClientOptions, resetForTests, signCertBinding, verifyCertBinding,
  certificateFingerprint, sameCertificateFingerprint, probePeerCertificate, PIN_MISMATCH_CODE,
  randomCertificateSerial, verifyPinnedEndpoint,
  existingTlsServerOptions, existingPinnedTlsClientOptions, certificateNamesIdentity, extractPeerFingerprint, extractPeerCertificateFingerprint,
} from './annex-tls';
import { createSelfSignedCertificate } from './annex-self-signed-cert';
import * as net from 'net';
import { publishAnnexConfig, type AnnexIdentity } from './annex-identity';
import { app } from 'electron';

function makeTestIdentity(): AnnexIdentity {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  const pubBase64 = publicKey.toString('base64');
  const hash = crypto.createHash('sha256').update(publicKey).digest('hex');
  const fingerprint = hash.slice(0, 32).match(/.{2}/g)!.join(':');

  return {
    publicKey: pubBase64,
    privateKey: privateKey.toString('base64'),
    fingerprint,
    createdAt: new Date().toISOString(),
  };
}

describe('annex-tls', () => {
  let tmpDir: string;
  let identity: AnnexIdentity;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-tls-test-'));
    (app as any).__setUserDataPath(tmpDir);
    resetForTests();
    identity = makeTestIdentity();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('existing-only startup credentials', () => {
    it('does not create or repair missing/corrupt credentials', async () => {
      expect(await existingTlsServerOptions(identity)).toBeNull();
      expect(fs.readdirSync(tmpDir)).toEqual([]);
      const file = path.join(tmpDir, 'annex-tls-cert.json'); fs.writeFileSync(file, '{broken');
      expect(await existingTlsServerOptions(identity)).toBeNull(); expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
    });
    it('uses the existing matching certificate without writing or rotating it', async () => {
      const cert = getOrCreateCert(identity); // Disposable synthetic credential fixture only.
      resetForTests();
      const file = path.join(tmpDir, 'annex-tls-cert.json'), original = fs.readFileSync(file, 'utf8');
      expect(await existingTlsServerOptions(identity)).toMatchObject({ options: { cert: cert.certPem, key: cert.keyPem, requestCert: true, rejectUnauthorized: false } });
      expect(await existingTlsServerOptions({ ...identity, fingerprint: 'another-identity' })).toBeNull();
      expect(fs.readFileSync(file, 'utf8')).toBe(original);
      expect(await existingPinnedTlsClientOptions(identity, { certPem: cert.certPem, fingerprint: certificateFingerprint(cert.certPem) })).toMatchObject({ options: { rejectUnauthorized: true, ca: [cert.certPem] } });
      expect(fs.readFileSync(file, 'utf8')).toBe(original);
    });
    it('retains the original TLS-file witness after equal-byte replacement and withdrawal', async () => {
      const cert = getOrCreateCert(identity); // Disposable synthetic credential fixture only.
      const server = await existingTlsServerOptions(identity);
      const client = await existingPinnedTlsClientOptions(identity, { certPem: cert.certPem, fingerprint: certificateFingerprint(cert.certPem) });
      expect(server?.current()).toBe(true); expect(client?.current()).toBe(true);
      const file = path.join(tmpDir, 'annex-tls-cert.json'), original = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file + '.next', original); fs.renameSync(file + '.next', file);
      expect(server?.current()).toBe(false); expect(client?.current()).toBe(false);
      fs.unlinkSync(file); expect(server?.current()).toBe(false); expect(client?.current()).toBe(false);
    });
  });

  describe('getOrCreateCert', () => {
    it('should generate a valid PEM certificate', () => {
      const cert = getOrCreateCert(identity);
      expect(cert.certPem).toContain('-----BEGIN CERTIFICATE-----');
      expect(cert.certPem).toContain('-----END CERTIFICATE-----');
      expect(cert.keyPem).toContain('PRIVATE KEY-----');
      expect(cert.keyPem).toContain('-----END');
    });

    it('should persist and reload across cache resets', () => {
      const cert1 = getOrCreateCert(identity);
      resetForTests();
      const cert2 = getOrCreateCert(identity);
      expect(cert1.certPem).toBe(cert2.certPem);
      expect(cert1.keyPem).toBe(cert2.keyPem);
    });

    it('should create the certificate file with 0600 permissions before chmod', () => {
      vi.mocked(fs.chmodSync).mockImplementation(() => undefined);
      getOrCreateCert(identity);
      const filePath = path.join(tmpDir, 'annex-tls-cert.json');
      const stats = fs.statSync(filePath);
      if (process.platform !== 'win32') {
        expect(stats.mode & 0o777).toBe(0o600);
      }
    });

    it('should return same cert on repeated calls', () => {
      const cert1 = getOrCreateCert(identity);
      const cert2 = getOrCreateCert(identity);
      expect(cert1.certPem).toBe(cert2.certPem);
    });

    it('should parse as valid X.509', () => {
      const cert = getOrCreateCert(identity);
      // Node.js can parse the cert
      const x509 = new crypto.X509Certificate(cert.certPem);
      expect(x509.subject).toContain(identity.fingerprint);
    });

    it('should set CN to the fingerprint', () => {
      const cert = getOrCreateCert(identity);
      const x509 = new crypto.X509Certificate(cert.certPem);
      expect(x509.subject).toContain(`CN=${identity.fingerprint}`);
    });

    it('should produce valid certs across 5 generations with different fingerprints', { timeout: 15_000 }, () => {
      // Regression test: hand-rolled ASN.1 was once flaky due to encoding edge cases.
      for (let i = 0; i < 5; i++) {
        resetForTests();
        const id = makeTestIdentity();
        (app as any).__setUserDataPath(fs.mkdtempSync(path.join(tmpDir, `iter-${i}-`)));
        const cert = getOrCreateCert(id);
        const x509 = new crypto.X509Certificate(cert.certPem);
        expect(x509.subject).toContain(`CN=${id.fingerprint}`);
      }
    });

    it('makes RSA certificates for new computers, which released desktops read with node-forge', () => {
      const { certPem } = getOrCreateCert(identity);
      expect(new crypto.X509Certificate(certPem).publicKey.asymmetricKeyDetails).toMatchObject({ modulusLength: 2048 });
      const read = forge.pki.certificateFromPem(certPem);
      expect(read.subject.attributes.filter((a) => a.name === 'commonName' || a.shortName === 'CN').map((a) => a.value)).toEqual([identity.fingerprint]);
      expect(read.verify(read)).toBe(true);
    });

    it('makes a P-256 one when asked, and keeps it whatever is asked for later', () => {
      const cert = getOrCreateCert(identity, { keyType: 'ec-p256' });
      expect(new crypto.X509Certificate(cert.certPem).publicKey.asymmetricKeyDetails).toMatchObject({ namedCurve: 'prime256v1' });
      resetForTests();
      expect(getOrCreateCert(identity)).toEqual(cert);
    });

    it.each([['ec-p256', 100], ['rsa-2048', 3]] as const)('is a self-signed %s certificate every time, whatever the serial and signature bytes', (keyType, times) => {
      const from = new Date('2026-01-01T00:00:00Z');
      const to = new Date('2036-01-01T00:00:00Z');
      for (let i = 0; i < times; i++) {
        const { certPem, keyPem } = createSelfSignedCertificate(identity.fingerprint, from, to, keyType);
        const x509 = new crypto.X509Certificate(certPem);
        expect(x509.publicKey.asymmetricKeyType).toBe(keyType === 'ec-p256' ? 'ec' : 'rsa');
        expect(x509.verify(x509.publicKey)).toBe(true);
        expect(x509.checkPrivateKey(crypto.createPrivateKey(keyPem))).toBe(true);
        expect([x509.subject, x509.issuer, x509.ca]).toEqual([`CN=${identity.fingerprint}`, `CN=${identity.fingerprint}`, true]);
        expect([Date.parse(x509.validFrom), Date.parse(x509.validTo)]).toEqual([from.getTime(), to.getTime()]);
      }
    });

    it.each([
      ['1949-12-31T23:59:59.000Z', 0x18, '1950-01-01T00:00:00.000Z', 0x17],
      ['2049-12-31T23:59:59.000Z', 0x17, '2050-01-01T00:00:00.000Z', 0x18],
    ])('writes dates outside 1950 to 2049 in the longer form X.509 needs: %s', (from, fromTag, to, toTag) => {
      const x509 = new crypto.X509Certificate(createSelfSignedCertificate('x', new Date(from), new Date(to), 'ec-p256').certPem);
      expect([x509.validFrom, x509.validTo].map((date) => new Date(date).toISOString())).toEqual([from, to]);
      const element = (date: string, tag: number) => {
        const digits = `${date.slice(tag === 0x17 ? 2 : 0, 19).replace(/[-:T]/g, '')}Z`;
        return Buffer.concat([Buffer.from([tag, digits.length]), Buffer.from(digits)]);
      };
      expect(x509.raw.includes(Buffer.concat([element(from, fromTag), element(to, toTag)]))).toBe(true);
    });

    it('refuses a date no certificate can have', () => {
      expect(() => createSelfSignedCertificate('x', new Date(), new Date('+010000-01-01T00:00:00Z'), 'ec-p256')).toThrow(RangeError);
    });

    it('names its identity and no other', async () => {
      const { certPem } = getOrCreateCert(identity);
      expect(certificateNamesIdentity(certPem, identity.fingerprint)).toBe(true);
      expect(certificateNamesIdentity(certPem, makeTestIdentity().fingerprint)).toBe(false);
      expect(certificateNamesIdentity('not a certificate', identity.fingerprint)).toBe(false);
      expect(await existingTlsServerOptions(identity)).not.toBeNull();
    });

    /** A saved certificate built with the given serial, using a native RSA key for speed. */
    function savedCertWithSerial(serialHex: string): { certPem: string; keyPem: string; generatedAt: string } {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const cert = forge.pki.createCertificate();
      cert.publicKey = forge.pki.publicKeyFromPem(publicKey.export({ type: 'spki', format: 'pem' }) as string);
      cert.serialNumber = serialHex;
      cert.validity.notBefore = new Date(Date.now() - 60_000);
      cert.validity.notAfter = new Date(Date.now() + 86_400_000);
      cert.setSubject([{ name: 'commonName', value: identity.fingerprint }]);
      cert.setIssuer(cert.subject.attributes);
      const keyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
      cert.sign(forge.pki.privateKeyFromPem(keyPem), forge.md.sha256.create());
      return { certPem: forge.pki.certificateToPem(cert), keyPem, generatedAt: new Date().toISOString() };
    }

    it('replaces a saved certificate that TLS cannot load (#2992)', () => {
      // forge drops one leading zero byte, so 00 00 43 is written as 00 43: not
      // minimal, which OpenSSL refuses as "illegal padding".
      const bad = savedCertWithSerial('0000' + '43' + 'ab'.repeat(13));
      expect(() => tls.createSecureContext({ cert: bad.certPem, key: bad.keyPem })).toThrow();
      const filePath = path.join(tmpDir, 'annex-tls-cert.json');
      fs.writeFileSync(filePath, JSON.stringify(bad));

      const cert = getOrCreateCert(identity);

      expect(cert.certPem).not.toBe(bad.certPem);
      expect(() => tls.createSecureContext({ cert: cert.certPem, key: cert.keyPem })).not.toThrow();
      expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).certPem).toBe(cert.certPem);
    });

    it('keeps a saved certificate that TLS can load', () => {
      const good = savedCertWithSerial(randomCertificateSerial());
      fs.writeFileSync(path.join(tmpDir, 'annex-tls-cert.json'), JSON.stringify(good));
      expect(getOrCreateCert(identity).certPem).toBe(good.certPem);
    });
  });

  describe('durable publication and recovery', () => {
    it('flushes complete cert/key bundles on first run without temporary files', () => {
      const sync = vi.spyOn(fs, 'fsyncSync');
      const cert = getOrCreateCert(identity);
      expect(sync).toHaveBeenCalled();
      expect(fs.readdirSync(tmpDir).sort()).toEqual(['annex-tls-cert.json', 'annex-tls-cert.json.bak']);
      for (const name of fs.readdirSync(tmpDir)) {
        expect(JSON.parse(fs.readFileSync(path.join(tmpDir, name), 'utf8'))).toEqual(cert);
      }
    });

    it('loads an existing legacy bundle without creating a backup or rewriting it', () => {
      const expected = getOrCreateCert(identity);
      const file = path.join(tmpDir, 'annex-tls-cert.json');
      fs.unlinkSync(`${file}.bak`);
      resetForTests();
      const write = vi.spyOn(fs, 'writeFileSync');
      expect(getOrCreateCert(identity)).toEqual(expected);
      expect(write).not.toHaveBeenCalled();
      expect(fs.existsSync(`${file}.bak`)).toBe(false);
    });

    it.each(['writeFileSync', 'fsyncSync', 'renameSync'] as const)('preserves the live pair and cache when %s fails', (operation) => {
      const expected = getOrCreateCert(identity);
      const file = path.join(tmpDir, 'annex-tls-cert.json');
      const original = fs.readFileSync(file, 'utf8');
      vi.spyOn(fs, operation).mockImplementationOnce(() => { throw new Error('interrupted'); });
      expect(() => publishAnnexConfig(file, '{replacement}')).toThrow('interrupted');
      expect(fs.readFileSync(file, 'utf8')).toBe(original);
      expect(getOrCreateCert(identity)).toBe(expected);
      expect(fs.readdirSync(tmpDir).some(name => name.includes('.tmp.'))).toBe(false);
    });

    it('retries persistence rather than caching an unsaved generated pair', () => {
      vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw new Error('interrupted'); });
      expect(() => getOrCreateCert(identity)).toThrow('interrupted');
      expect(fs.readdirSync(tmpDir)).toEqual([]);
      const saved = getOrCreateCert(identity);
      expect(JSON.parse(fs.readFileSync(path.join(tmpDir, 'annex-tls-cert.json'), 'utf8'))).toEqual(saved);
    });

    it('recovers the committed pair after interruption between backup and primary publication', () => {
      const file = path.join(tmpDir, 'annex-tls-cert.json');
      const rename = fs.renameSync;
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (to === file) throw new Error('primary interrupted');
        rename(from, to);
      });
      expect(() => getOrCreateCert(identity)).toThrow('primary interrupted');
      expect(fs.existsSync(file)).toBe(false);
      const backup = JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'));
      expect(fs.readdirSync(tmpDir)).toEqual(['annex-tls-cert.json.bak']);
      vi.restoreAllMocks();
      expect(getOrCreateCert(identity)).toEqual(backup);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(backup);
    });

    it.each(['truncated', 'schema', 'pem', 'RSA certificate, RSA key', 'RSA certificate, EC key', 'EC certificate, RSA key', 'missing', 'unreadable'])('recovers the exact earlier pair for a primary: %s', (damage) => {
      const expected = getOrCreateCert(identity, { keyType: damage.startsWith('EC') ? 'ec-p256' : 'rsa-2048' });
      const file = path.join(tmpDir, 'annex-tls-cert.json');
      const backup = fs.readFileSync(`${file}.bak`, 'utf8');
      resetForTests();
      if (damage === 'missing') fs.unlinkSync(file);
      else if (damage === 'pem') fs.writeFileSync(file, JSON.stringify({ ...expected, certPem: 'invalid PEM' }));
      else if (damage.endsWith('key')) {
        // A valid key, but another one's. OpenSSL takes one of another type without a word.
        const { privateKey } = damage.endsWith('EC key')
          ? crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }) : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        fs.writeFileSync(file, JSON.stringify({ ...expected, keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) }));
      } else fs.writeFileSync(file, damage === 'schema' ? '{}' : '{truncated');
      if (damage === 'unreadable') {
        const read = fs.readFileSync;
        vi.spyOn(fs, 'readFileSync').mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
          if (args[0] === file) throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
          return read(...args);
        });
      }
      expect(getOrCreateCert(identity)).toEqual(expected);
      vi.restoreAllMocks();
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(expected);
      expect(fs.readFileSync(`${file}.bak`, 'utf8')).toBe(backup);
      expect(() => tls.createSecureContext({ cert: expected.certPem, key: expected.keyPem })).not.toThrow();
    });

    it('keeps the last valid pair when primary restoration fails', () => {
      const expected = getOrCreateCert(identity);
      const file = path.join(tmpDir, 'annex-tls-cert.json');
      const backup = fs.readFileSync(`${file}.bak`, 'utf8');
      fs.writeFileSync(file, '{broken');
      resetForTests();
      vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('interrupted'); });
      expect(() => getOrCreateCert(identity)).toThrow('interrupted');
      expect(fs.readFileSync(`${file}.bak`, 'utf8')).toBe(backup);
      expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
      expect(fs.readdirSync(tmpDir).some(name => name.includes('.tmp.'))).toBe(false);
      expect(getOrCreateCert(identity)).toEqual(expected);
    });
  });

  describe('randomCertificateSerial', () => {
    it('is 16 bytes with a first byte from 0x01 to 0x7f', () => {
      for (let i = 0; i < 4096; i++) {
        const serial = randomCertificateSerial();
        expect(serial).toMatch(/^[0-9a-f]{32}$/);
        const first = parseInt(serial.slice(0, 2), 16);
        expect(first).toBeGreaterThanOrEqual(0x01);
        expect(first).toBeLessThanOrEqual(0x7f);
      }
    });
  });

  describe('createTlsServerOptions', () => {
    it('should return valid TLS options', () => {
      const opts = createTlsServerOptions(identity);
      expect(opts.cert).toBeTruthy();
      expect(opts.key).toBeTruthy();
      expect(opts.requestCert).toBe(true);
      expect(opts.rejectUnauthorized).toBe(false);
      expect(opts).toMatchObject({ minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3', sessionTimeout: 300 });
      expect(opts.ticketKeys).toHaveLength(48);
      expect(createTlsServerOptions(identity).ticketKeys).not.toEqual(opts.ticketKeys);
    });
  });

  describe('pinned client connections', () => {
    type Credentials = { cert: string; key: string };

    /** A self-signed certificate (native RSA key, signed with forge) with a chosen name and dates. */
    function certificateFor(cn: string, validity: { notBefore?: Date; notAfter?: Date } = {}): Credentials {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const cert = forge.pki.createCertificate();
      cert.publicKey = forge.pki.publicKeyFromPem(publicKey.export({ type: 'spki', format: 'pem' }) as string);
      cert.serialNumber = randomCertificateSerial();
      cert.validity.notBefore = validity.notBefore ?? new Date(Date.now() - 60_000);
      cert.validity.notAfter = validity.notAfter ?? new Date(Date.now() + 86_400_000);
      cert.setSubject([{ name: 'commonName', value: cn }]);
      cert.setIssuer(cert.subject.attributes);
      const keyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
      cert.sign(forge.pki.privateKeyFromPem(keyPem), forge.md.sha256.create());
      return { cert: forge.pki.certificateToPem(cert), key: keyPem };
    }

    /** A loopback HTTPS server that counts every request it receives. */
    async function serve(credentials: Credentials): Promise<{ port: number; requests: string[]; close: () => Promise<void> }> {
      const requests: string[] = [];
      const server = https.createServer({ ...credentials, requestCert: true, rejectUnauthorized: false }, (req, res) => {
        requests.push(`${req.method} ${req.url}`);
        req.resume();
        res.end('{}');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      return { port: (server.address() as { port: number }).port, requests, close: () => new Promise((r) => server.close(() => r())) };
    }

    function get(port: number, options: tls.ConnectionOptions): Promise<{ status?: number; code?: string }> {
      return new Promise((resolve) => {
        const req = https.request({ host: '127.0.0.1', port, path: '/api/v1/status', method: 'POST', agent: false, ...options,
          headers: { Authorization: 'Bearer must-not-arrive' } }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode })); });
        req.on('error', (err: NodeJS.ErrnoException) => resolve({ code: err.code }));
        req.end('request body');
      });
    }

    it('reaches the satellite showing the pinned certificate', async () => {
      const satellite = getOrCreateCert(makeTestIdentity());
      resetForTests();
      const server = await serve({ cert: satellite.certPem, key: satellite.keyPem });
      try {
        const options = createPinnedTlsClientOptions(identity, { certPem: satellite.certPem, fingerprint: certificateFingerprint(satellite.certPem) });
        expect(await get(server.port, options)).toEqual({ status: 200 });
        expect(server.requests).toEqual(['POST /api/v1/status']);
      } finally { await server.close(); }
    }, 30_000); // synchronous RSA-2048 key generation for the satellite certificate, then a pinned HTTPS request to a loopback server

    describe.each(['rsa', 'ecdsa'] as const)('with an %s server', (serverKind) => {
      it.each(['rsa', 'ecdsa'] as const)('pins, identifies and resumes an %s client over TLS 1.3', async (clientKind) => {
        /** The RSA one is as node-forge made them for earlier versions: it must load as it is. */
        const load = (owner: AnnexIdentity, kind: 'rsa' | 'ecdsa') => {
          const file = path.join(tmpDir, 'annex-tls-cert.json');
          fs.rmSync(file, { force: true });
          fs.rmSync(`${file}.bak`, { force: true });
          resetForTests();
          const saved = kind === 'rsa' ? certificateFor(owner.fingerprint) : undefined;
          if (saved) fs.writeFileSync(file, JSON.stringify({ certPem: saved.cert, keyPem: saved.key, generatedAt: new Date().toISOString() }));
          const cert = getOrCreateCert(owner, { keyType: 'ec-p256' });
          if (saved) expect(cert.certPem).toBe(saved.cert);
          expect(new crypto.X509Certificate(cert.certPem).publicKey.asymmetricKeyType).toBe(kind === 'rsa' ? 'rsa' : 'ec');
          return cert.certPem;
        };
        const satellite = makeTestIdentity();
        const serverPem = load(satellite, serverKind);
        const seen: Array<[string | null, string | undefined]> = [];
        const server = tls.createServer(createTlsServerOptions(satellite), (peer) => {
          peer.on('error', () => {});
          seen.push([extractPeerFingerprint(peer), extractPeerCertificateFingerprint(peer)]);
          peer.end('hello');
        });
        const clientPem = load(identity, clientKind);
        const options = createPinnedTlsClientOptions(identity, { certPem: serverPem, fingerprint: certificateFingerprint(serverPem) });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const connect = async (session?: Buffer) => {
          const peer = tls.connect({ ...options, host: '127.0.0.1', port: (server.address() as net.AddressInfo).port, session });
          let ticket: Buffer | undefined;
          peer.on('session', (next) => { ticket = next; });
          await once(peer, 'secureConnect');
          const result = { protocol: peer.getProtocol(), resumed: peer.isSessionReused() };
          peer.resume();
          await once(peer, 'close');
          return { ...result, ticket };
        };
        try {
          const first = await connect();
          expect(first).toMatchObject({ protocol: 'TLSv1.3', resumed: false, ticket: expect.any(Buffer) });
          expect(await connect(first.ticket)).toMatchObject({ protocol: 'TLSv1.3', resumed: true });
          // A ticket from before the keys were replaced means a full handshake, not a failure.
          server.setTicketKeys(crypto.randomBytes(48));
          expect(await connect(first.ticket)).toMatchObject({ protocol: 'TLSv1.3', resumed: false });
          // A resumed connection still says exactly who is calling.
          expect(seen).toEqual(Array(3).fill([identity.fingerprint, certificateFingerprint(clientPem)]));
        } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
      });
    });

    it('refuses a server with the same name but another certificate before anything is sent', async () => {
      const satelliteIdentity = makeTestIdentity();
      const satellite = getOrCreateCert(satelliteIdentity);
      resetForTests();
      const sameName = certificateFor(satelliteIdentity.fingerprint);
      const server = await serve(sameName);
      try {
        const options = createPinnedTlsClientOptions(identity, { certPem: satellite.certPem, fingerprint: certificateFingerprint(satellite.certPem) });
        const result = await get(server.port, options);
        expect(result.status).toBeUndefined();
        expect(result.code).toBeTruthy();
        expect(server.requests).toEqual([]);
      } finally { await server.close(); }
    }, 30_000); // two synchronous RSA-2048 key generations (satellite and same-name impostor), then a refused loopback HTTPS handshake

    it('refuses the right key behind a different certificate', async () => {
      const pinnedCert = certificateFor('satellite');
      const server = await serve(pinnedCert);
      try {
        // Pinned to the certificate's hash, so trusting the same PEM under another hash fails closed.
        expect(() => createPinnedTlsClientOptions(identity, { certPem: pinnedCert.cert, fingerprint: 'AB'.repeat(32) }))
          .toThrow(expect.objectContaining({ code: PIN_MISMATCH_CODE }));
        expect(server.requests).toEqual([]);
      } finally { await server.close(); }
    }, 30_000); // synchronous RSA-2048 key generation for the pinned certificate, and a loopback HTTPS server

    it("enforces the satellite certificate's end date, so an expired one needs pairing again", async () => {
      const expired = certificateFor('satellite', { notBefore: new Date(Date.now() - 2 * 86_400_000), notAfter: new Date(Date.now() - 86_400_000) });
      const server = await serve(expired);
      try {
        const options = createPinnedTlsClientOptions(identity, { certPem: expired.cert, fingerprint: certificateFingerprint(expired.cert) });
        expect(await get(server.port, options)).toEqual({ code: 'CERT_HAS_EXPIRED' });
        expect(server.requests).toEqual([]);
      } finally { await server.close(); }
    }, 30_000); // synchronous RSA-2048 key generation for the expired certificate, then a refused loopback HTTPS handshake

    describe('checking a saved route (#3608)', () => {
      /** A TLS server that records every byte of application data it receives after the handshake. */
      async function tlsServer(credentials: { cert: string; key: string }) {
        const received: Buffer[] = [];
        let openRaw = 0;
        let openTls = 0;
        let seenConnection = false;
        let markClosed!: () => void;
        const closed = new Promise<void>((resolve) => { markClosed = resolve; });
        const maybeDone = () => { if (seenConnection && openRaw === 0 && openTls === 0) markClosed(); };
        const server = tls.createServer({ ...credentials, requestCert: true, rejectUnauthorized: false }, (socket) => {
          openTls++;
          socket.on('data', (chunk) => received.push(chunk));
          socket.on('error', () => { /* the client closes at once */ });
          socket.once('close', () => { openTls--; maybeDone(); });
        });
        server.on('connection', (raw) => {
          seenConnection = true;
          openRaw++;
          raw.once('close', () => { openRaw--; maybeDone(); });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        return { port: (server.address() as net.AddressInfo).port, received, closed, close: () => new Promise<void>((r) => server.close(() => r())) };
      }

      /** A byte-transparent TCP forward on loopback, like one a person runs themselves. */
      async function forward(targetPort: number, listenPort = 0) {
        const sockets = new Set<net.Socket>();
        const server = net.createServer((client) => {
          const upstream = net.connect(targetPort, '127.0.0.1');
          sockets.add(client); sockets.add(upstream);
          client.pipe(upstream); upstream.pipe(client);
          const end = () => { client.destroy(); upstream.destroy(); };
          client.on('error', end); upstream.on('error', end);
        });
        await new Promise<void>((resolve) => server.listen(listenPort, '127.0.0.1', () => resolve()));
        return {
          port: (server.address() as net.AddressInfo).port,
          close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
        };
      }

      const pinnedFor = (certPem: string) => createPinnedTlsClientOptions(identity, { certPem, fingerprint: certificateFingerprint(certPem) });

      it('completes a pinned TLS handshake only: no application request, nothing written after it', async () => {
        const satellite = getOrCreateCert(makeTestIdentity());
        resetForTests();
        const server = await tlsServer({ cert: satellite.certPem, key: satellite.keyPem });
        try {
          await expect(verifyPinnedEndpoint('127.0.0.1', server.port, pinnedFor(satellite.certPem), 5_000)).resolves.toBeUndefined();
          await server.closed;
          expect(Buffer.concat(server.received).length).toBe(0);
        } finally { await server.close(); }
      }, 30_000); // synchronous RSA-2048 key generation, then a real pinned TLS handshake against a loopback server

      it('rejects another certificate during the handshake, before any application data', async () => {
        const pinned = getOrCreateCert(makeTestIdentity());
        resetForTests();
        const server = await tlsServer(certificateFor('another computer'));
        try {
          await expect(verifyPinnedEndpoint('127.0.0.1', server.port, pinnedFor(pinned.certPem), 5_000)).rejects.toMatchObject({ code: expect.any(String) });
          await server.closed;
          expect(Buffer.concat(server.received).length).toBe(0);
        } finally { await server.close(); }
      }, 30_000); // two synchronous RSA-2048 key generations (pinned and impostor), then a refused loopback TLS handshake

      it('gives up after its time limit on an address that never completes a handshake', async () => {
        const held: net.Socket[] = [];
        const silent = net.createServer((socket) => { held.push(socket); socket.on('error', () => {}); });
        await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', () => resolve()));
        const satellite = getOrCreateCert(makeTestIdentity());
        resetForTests();
        try {
          const started = Date.now();
          await expect(verifyPinnedEndpoint('127.0.0.1', (silent.address() as net.AddressInfo).port, pinnedFor(satellite.certPem), 200))
            .rejects.toMatchObject({ code: 'ETIMEDOUT' });
          expect(Date.now() - started).toBeLessThan(5_000);
        } finally { held.forEach((socket) => socket.destroy()); await new Promise<void>((r) => silent.close(() => r())); }
      }, 30_000); // synchronous RSA-2048 key generation, then a real handshake time limit against a silent loopback socket

      it('works through a byte-transparent forward, fails while it is down, and works again when it is back', async () => {
        const satellite = getOrCreateCert(makeTestIdentity());
        resetForTests();
        const server = await tlsServer({ cert: satellite.certPem, key: satellite.keyPem });
        let fwd = await forward(server.port);
        const port = fwd.port;
        try {
          await expect(verifyPinnedEndpoint('127.0.0.1', port, pinnedFor(satellite.certPem), 5_000)).resolves.toBeUndefined();
          await fwd.close();
          await expect(verifyPinnedEndpoint('127.0.0.1', port, pinnedFor(satellite.certPem), 5_000)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
          fwd = await forward(server.port, port);
          await expect(verifyPinnedEndpoint('127.0.0.1', port, pinnedFor(satellite.certPem), 5_000)).resolves.toBeUndefined();
          expect(Buffer.concat(server.received).length).toBe(0);
        } finally { await fwd.close(); await server.close(); }
      }, 30_000); // synchronous RSA-2048 key generation, then three loopback TLS handshakes through a TCP forward that is closed and reopened
    });

    it('reads a server certificate for comparison without sending a request', async () => {
      const shown = certificateFor('satellite');
      const server = await serve(shown);
      try {
        const probed = await probePeerCertificate('127.0.0.1', server.port);
        expect(probed.fingerprint).toBe(certificateFingerprint(shown.cert));
        expect(sameCertificateFingerprint(certificateFingerprint(probed.certPem), probed.fingerprint)).toBe(true);
        expect(server.requests).toEqual([]);
      } finally { await server.close(); }
    }, 30_000); // synchronous RSA-2048 key generation, then a loopback TLS handshake to read the server certificate
  });

  describe('certificate binding', () => {
    it("verifies this instance's own certificate against its identity key, and nothing else", () => {
      const der = new crypto.X509Certificate(getOrCreateCert(identity).certPem).raw;
      const binding = signCertBinding(identity);
      expect(verifyCertBinding(identity.publicKey, der, binding)).toBe(true);
      expect(verifyCertBinding(makeTestIdentity().publicKey, der, binding)).toBe(false);
      expect(verifyCertBinding(identity.publicKey, Buffer.from('another certificate'), binding)).toBe(false);
      expect(verifyCertBinding(identity.publicKey, der, undefined)).toBe(false);
      expect(verifyCertBinding('not-a-key', der, binding)).toBe(false);
    });
  });

  it('compares certificate hashes whatever the colons or case', () => {
    expect(sameCertificateFingerprint('AB:'.repeat(31) + 'AB', 'ab'.repeat(32))).toBe(true);
    expect(sameCertificateFingerprint('ab'.repeat(32), 'ac'.repeat(32))).toBe(false);
    expect(sameCertificateFingerprint(undefined, undefined)).toBe(false);
  });
});
