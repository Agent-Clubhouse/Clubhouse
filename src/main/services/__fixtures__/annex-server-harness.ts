/**
 * Shared loopback HTTP/TLS request and pairing-harness helpers for Annex server
 * unit suites. Imports no production Annex modules at runtime so each test file
 * retains full ownership of its hoisted vi.mock() declarations and resets.
 */
import http from 'http';
import https from 'https';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type * as tls from 'tls';
import forgeLib from 'node-forge';
import { expect, vi } from 'vitest';

export interface AnnexServerHarnessDeps {
  annexServer: {
    start: () => void;
    getStatus: () => { port: number; pin: string; pairingPort?: number };
  };
  annexSettings: {
    getLastPorts: () => { mainPort: number; pairingPort: number };
  };
  annexTls: {
    extractPeerFingerprint: (socket: tls.TLSSocket) => string | null;
  };
}

/** The paired controller every suite connection presents unless a test says otherwise. */
export const TEST_CONTROLLER = {
  fingerprint: 'c0:c0:c0:c0',
  publicKey: 'controller-public-key',
  alias: 'Test Controller',
  icon: 'computer',
  color: 'indigo',
  pairedAt: '2026-01-01T00:00:00.000Z',
  lastSeen: '2026-01-01T00:00:00.000Z',
  role: 'controller' as const,
  tlsCertificateFingerprint: 'AB:CD:EF:01',
};

export function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

export function createAnnexServerTestHarness(deps: AnnexServerHarnessDeps) {
  /** Throwaway TLS credentials for the suite's server and clients (loopback only). */
  let testCredentials: { cert: string; key: string } | null = null;

  function suiteCredentials(): { cert: string; key: string } {
    if (testCredentials) return testCredentials;
    const keys = forgeLib.pki.rsa.generateKeyPair(2048);
    const cert = forgeLib.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '01';
    cert.validity.notBefore = new Date(Date.now() - 60_000);
    cert.validity.notAfter = new Date(Date.now() + 86_400_000);
    cert.setSubject([{ name: 'commonName', value: 'annex-server-test' }]);
    cert.setIssuer(cert.subject.attributes);
    cert.sign(keys.privateKey, forgeLib.md.sha256.create());
    testCredentials = {
      cert: forgeLib.pki.certificateToPem(cert),
      key: forgeLib.pki.privateKeyToPem(keys.privateKey),
    };
    return testCredentials;
  }

  function request(
    port: number,
    method: string,
    routePath: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      // The pairing port is plain HTTP; the main port is TLS only.
      const plain = port === deps.annexServer.getStatus().pairingPort;
      const transport = plain ? http : https;
      const req = transport.request({
        hostname: '127.0.0.1',
        port,
        path: routePath,
        method,
        ...(plain ? {} : { ...suiteCredentials(), rejectUnauthorized: false, agent: false }),
        headers: {
          'Content-Type': 'application/json',
          ...headers,
        },
      }, (res) => {
        let data = '';
        res.on('data', (chunk: Buffer | string) => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode || 0, body: data }));
      });
      req.on('error', reject);
      if (body !== undefined) req.write(JSON.stringify(body));
      req.end();
    });
  }

  /** Starts the server; every request then comes from TEST_CONTROLLER, already paired and pinned. */
  async function startAndPair(): Promise<{ port: number; token: string; pin: string }> {
    deps.annexServer.start();
    await waitForListeners(1_000);
    const status = deps.annexServer.getStatus();
    const previousPorts = deps.annexSettings.getLastPorts();
    if (previousPorts.mainPort) expect(status.port).toBe(previousPorts.mainPort);
    if (previousPorts.pairingPort) expect(status.pairingPort).toBe(previousPorts.pairingPort);
    // `token` is kept so call sites read the same; the server ignores Authorization headers.
    return { port: status.port, token: 'ignored-bearer', pin: status.pin };
  }

  /** Each port is published after its own listener binds. */
  async function waitForListeners(timeout = 10_000): Promise<void> {
    await vi.waitFor(async () => {
      // Let Node report both binds before the first check. A synchronous
      // check always misses and costs one polling interval per server.
      await nextTurn();
      const status = deps.annexServer.getStatus();
      expect(status.port).toBeGreaterThan(0);
      expect(status.pairingPort).toBeGreaterThan(0);
    }, { timeout });
  }

  /** The next connection presents no paired identity. */
  function asUnpaired(): void {
    vi.mocked(deps.annexTls.extractPeerFingerprint).mockReturnValueOnce(null);
  }

  return { suiteCredentials, request, startAndPair, waitForListeners, asUnpaired };
}
