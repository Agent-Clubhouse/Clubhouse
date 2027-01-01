/**
 * Annex V2 Remote PTY Control E2E Tests
 *
 * Single Electron instance (satellite) + Node.js mTLS WebSocket client.
 * Proves bidirectional PTY control — the core value proposition of Annex V2.
 *
 * CI constraint: No agent CLI binary available. We use shell terminals
 * (pty.spawnShell) as the control surface instead.
 *
 * It also holds the checks annex-v2/minimal-test.spec.ts ran in a launch of its
 * own (#4717). The first paint and the preload API run first, straight after the
 * default launch and before any Annex setup; Annex is enabled and paired in the
 * `enabled server` describe's beforeAll, whose last poll sample the status test
 * checks, and the same sample's port and PIN then pair the PTY identity. The rest
 * of those checks (identity, plain-port pairing, PIN pairing, lockout, flag round
 * trip) come after the PTY tests, which never read the PIN. The lockout is last
 * and unlocks in a finally, so its counters and the rotated PIN reach no other
 * test. The moved checks keep their old 120s limit; the PTY tests keep 180s.
 */
import { test, expect, _electron as electron, Page } from '@playwright/test';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { launchApp } from '../launch';
import {
  enableAnnexViaPreload,
  getAnnexStatus,
  getRawAnnexStatus,
  pairOverTls,
  plainPairingPortRequest,
  sameCertFingerprint,
  tryPairOverTls,
  connectWsWithoutCertificate,
  upgradeOutcome,
  waitForOpen,
  waitForMessage,
  collectPtyData,
} from './helpers';
import { generateTestIdentity, connectMtlsWs, type TestIdentity } from './tls-test-utils';

const SCREENSHOTS_DIR = path.resolve(__dirname, 'screenshots');
fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });

/** Cross-platform safe directory for PTY cwd.
 * os.tmpdir() is blocked on macOS (/private/var is restricted).
 * Use the user's home directory instead. */
const SHELL_CWD = os.homedir();

let electronApp: Awaited<ReturnType<typeof electron.launch>>;
let window: Page;
let identity: TestIdentity;
/** The vestigial token from pairing: it authenticates nothing. */
let token: string;
let satPort: number;
/** The last status the enabling poll read, before anything paired. */
let initialStatus: Record<string, any> | undefined;

test.setTimeout(180_000);

test.beforeAll(async () => {
  // Launch satellite. Annex setup waits for the describes below, so the
  // first test sees the app as the launch left it.
  ({ electronApp, window } = await launchApp());
});

test.afterAll(async () => {
  await electronApp?.close();
});

test.describe('startup', () => {
  test.describe.configure({ timeout: 120_000 });

  test('app renders UI (not blank screen)', async () => {
    const root = window.locator('#root');
    await expect(root).toBeVisible({ timeout: 5_000 });
    const titleBar = window.locator('[data-testid="title-bar"]');
    await expect(titleBar).toBeVisible({ timeout: 5_000 });
    await expect(titleBar).toHaveText(/\S/, { timeout: 5_000 });
    const childCount = await root.evaluate((el) => el.children.length);
    expect(childCount).toBeGreaterThan(0);
  });

  test('annex preload API is available', async () => {
    const hasAnnex = await window.evaluate(() => {
      const w = window as any;
      return {
        annex: typeof w.clubhouse?.annex === 'object',
        annexGetSettings: typeof w.clubhouse?.annex?.getSettings === 'function',
        annexGetStatus: typeof w.clubhouse?.annex?.getStatus === 'function',
        annexSaveSettings: typeof w.clubhouse?.annex?.saveSettings === 'function',
        annexListPeers: typeof w.clubhouse?.annex?.listPeers === 'function',
        annexClient: typeof w.clubhouse?.annexClient === 'object',
        annexClientGetSatellites: typeof w.clubhouse?.annexClient?.getSatellites === 'function',
      };
    });

    expect(hasAnnex.annex).toBe(true);
    expect(hasAnnex.annexGetSettings).toBe(true);
    expect(hasAnnex.annexGetStatus).toBe(true);
    expect(hasAnnex.annexSaveSettings).toBe(true);
    expect(hasAnnex.annexListPeers).toBe(true);
    expect(hasAnnex.annexClient).toBe(true);
    expect(hasAnnex.annexClientGetSatellites).toBe(true);
  });
});

test.describe('enabled server', () => {
  test.describe.configure({ timeout: 120_000 });

  test.beforeAll(async () => {
    // Enable Annex
    initialStatus = await enableAnnexViaPreload(window);
  });

  // The server must be advertising by the end of the enabling poll, with a PIN no pairing has used.
  test('annex server returns status with a PIN', async () => {
    const status = initialStatus ?? {};
    expect(status.advertising).toBe(true);
    expect(status.port).toBeGreaterThan(0);
    expect(status.pin).toBeTruthy();
    expect(typeof status.pin).toBe('string');
    expect(status.pin.length).toBeGreaterThanOrEqual(4);
  });
});

test.describe('satellite', () => {
  test.beforeAll(async () => {
    // Enable Annex, unless the enabled-server describe just did (a retried or
    // later test can run in a fresh worker that skipped it)
    const status = initialStatus ?? await enableAnnexViaPreload(window);
    satPort = status.port;

    // Generate test identity
    identity = generateTestIdentity();

    // Pair over TLS with the identity's client certificate, which the server pins
    const pairResult = await pairOverTls('127.0.0.1', satPort, status.pin, identity);
    token = pairResult.token;

    console.log(`Satellite ready: port=${satPort}`);
    console.log(`Test identity fingerprint: ${identity.fingerprint}`);
  });

  test('mTLS WebSocket receives snapshot with protocolVersion 2', async () => {
    const ws = connectMtlsWs('127.0.0.1', satPort, identity);
    try {
      await waitForOpen(ws, 10_000);
      const snapshot = await waitForMessage(ws, 'snapshot', 15_000);

      expect(snapshot.type).toBe('snapshot');
      expect(snapshot.payload).toBeTruthy();

      const payload = snapshot.payload as Record<string, unknown>;
      // The snapshot should have the expected structure
      expect(payload).toHaveProperty('projects');
      expect(payload).toHaveProperty('lastSeq');
    } finally {
      ws.close();
    }
  });

  test('a WebSocket with the pairing token but no client certificate is refused at the upgrade', async () => {
    // No socket opens, so no control message (pty:input or any other) can be sent on one.
    const outcome = await upgradeOutcome(connectWsWithoutCertificate('127.0.0.1', satPort, `token=${encodeURIComponent(token)}`));
    expect(outcome).toEqual({ status: 401, body: { error: 'unauthorized', message: expect.any(String) } });
  });

  test('spawn shell, send echo command, receive output back', async () => {
    const shellId = `remote-shell-${Date.now()}`;

    // Connect via mTLS first so we don't miss early pty:data events
    const ws = connectMtlsWs('127.0.0.1', satPort, identity);
    try {
      await waitForOpen(ws, 10_000);

      // Drain the initial snapshot
      await waitForMessage(ws, 'snapshot', 10_000);

      // Spawn a shell on the satellite
      await window.evaluate(
        async ([id, cwd]: [string, string]) => {
          await (window as any).clubhouse.pty.spawnShell(id, cwd);
        },
        [shellId, SHELL_CWD] as [string, string],
      );

      // Wait for the shell prompt to arrive as pty:data (proves event bus → WS works)
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          ws.removeListener('message', onMsg);
          resolve();
        }, 5_000);
        function onMsg(data: import('ws').Data) {
          try {
            const msg = JSON.parse(data.toString());
            if (msg.type === 'pty:data' && msg.payload?.agentId === shellId) {
              clearTimeout(timeout);
              ws.removeListener('message', onMsg);
              resolve();
            }
          } catch { /* ignore */ }
        }
        ws.on('message', onMsg);
      });

      // Send echo command to the shell
      const marker = `ANNEX_E2E_MARKER_${Date.now()}`;
      ws.send(JSON.stringify({
        type: 'pty:input',
        payload: { agentId: shellId, data: `echo ${marker}\n` },
      }));

      // Collect pty:data until we see the marker
      const output = await collectPtyData(ws, marker, 30_000);
      expect(output).toContain(marker);

      console.log(`Bidirectional PTY control verified: marker "${marker}" appeared in output`);

      // Cleanup: kill the shell
      ws.send(JSON.stringify({
        type: 'agent:kill',
        payload: { agentId: shellId },
      }));
      await waitForMessage(ws, 'agent:kill:ack', 15_000);
    } finally {
      ws.close();
    }

    await window.screenshot({ path: path.join(SCREENSHOTS_DIR, 'remote-pty-echo.png') });
  });

  test('pty:resize accepted without error', async () => {
    const shellId = `resize-shell-${Date.now()}`;

    // Spawn a shell
    await window.evaluate(
      async ([id, cwd]: [string, string]) => {
        await (window as any).clubhouse.pty.spawnShell(id, cwd);
      },
      [shellId, SHELL_CWD] as [string, string],
    );
    // No settle needed: spawnShell's IPC resolves only after main has registered the
    // shell session (pty-manager spawnShell sets it before returning), as the buffer test relies on.

    const ws = connectMtlsWs('127.0.0.1', satPort, identity);
    try {
      await waitForOpen(ws, 10_000);
      await waitForMessage(ws, 'snapshot', 10_000);

      // Send resize — should not produce an error
      ws.send(JSON.stringify({
        type: 'pty:resize',
        payload: { agentId: shellId, cols: 120, rows: 40 },
      }));

      // Wait a moment — no error message should arrive
      const errorOrTimeout = await waitForMessage(ws, 'error', 3_000).catch(() => null);
      expect(errorOrTimeout).toBeNull();

      // Cleanup
      ws.send(JSON.stringify({
        type: 'agent:kill',
        payload: { agentId: shellId },
      }));
      // The kill ack may or may not arrive depending on timing
      await waitForMessage(ws, 'agent:kill:ack', 15_000).catch(() => {});
    } finally {
      ws.close();
    }
  });

  test('agent:kill terminates remote shell', async () => {
    const shellId = `kill-shell-${Date.now()}`;

    // Spawn a shell
    await window.evaluate(
      async ([id, cwd]: [string, string]) => {
        await (window as any).clubhouse.pty.spawnShell(id, cwd);
      },
      [shellId, SHELL_CWD] as [string, string],
    );
    // No settle needed: spawnShell's IPC resolves only after main has registered the
    // shell session (pty-manager spawnShell sets it before returning), as the buffer test relies on.

    const ws = connectMtlsWs('127.0.0.1', satPort, identity);
    try {
      await waitForOpen(ws, 10_000);
      await waitForMessage(ws, 'snapshot', 10_000);

      // Subscribe before sending: confirmed shutdown broadcasts exit before ack.
      const stopped = Promise.all([
        waitForMessage(ws, 'pty:exit', 15_000),
        waitForMessage(ws, 'agent:kill:ack', 15_000),
      ]);
      ws.send(JSON.stringify({
        type: 'agent:kill',
        payload: { agentId: shellId },
      }));
      const [exit, ack] = await stopped;
      expect((exit.payload as Record<string, unknown>).agentId).toBe(shellId);
      expect((ack.payload as Record<string, unknown>).agentId).toBe(shellId);
    } finally {
      ws.close();
    }
  });

  test('pty:input over 64KB rejected', async () => {
    const ws = connectMtlsWs('127.0.0.1', satPort, identity);
    try {
      await waitForOpen(ws, 10_000);
      await waitForMessage(ws, 'snapshot', 10_000);

      // Send a payload over 64KB
      const bigData = 'x'.repeat(65 * 1024);
      ws.send(JSON.stringify({
        type: 'pty:input',
        payload: { agentId: 'any', data: bigData },
      }));

      const error = await waitForMessage(ws, 'error', 10_000);
      expect(error.type).toBe('error');
      const errorPayload = error.payload as Record<string, unknown>;
      expect(errorPayload.message).toContain('64KB');
    } finally {
      ws.close();
    }
  });

  test('buffer endpoint returns output after shell produces data', async () => {
    const shellId = `buffer-shell-${Date.now()}`;

    // Spawn a shell on the satellite
    await window.evaluate(
      async ([id, cwd]: [string, string]) => {
        await (window as any).clubhouse.pty.spawnShell(id, cwd);
      },
      [shellId, SHELL_CWD] as [string, string],
    );

    const ws = connectMtlsWs('127.0.0.1', satPort, identity);
    try {
      await waitForOpen(ws, 10_000);
      await waitForMessage(ws, 'snapshot', 10_000);

      // Send a command to produce known output
      const marker = `BUFFER_TEST_${Date.now()}`;
      ws.send(JSON.stringify({
        type: 'pty:input',
        payload: { agentId: shellId, data: `echo ${marker}\n` },
      }));

      // Wait for the marker to appear in pty:data
      await collectPtyData(ws, marker, 30_000);

      // Now fetch the buffer via REST — this is what the controller uses
      // when switching back to a remote agent tab
      const https = await import('https');
      const bufferData = await new Promise<string>((resolve, reject) => {
        const url = `https://127.0.0.1:${satPort}/api/v1/agents/${encodeURIComponent(shellId)}/buffer`;
        const req = https.get(url, {
          cert: identity.certPem,
          key: identity.keyPem,
          rejectUnauthorized: false,
          timeout: 5000,
        }, (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error(`Buffer endpoint returned ${res.statusCode}`));
            return;
          }
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      });

      expect(bufferData.length).toBeGreaterThan(0);
      expect(bufferData).toContain(marker);
      console.log(`Buffer persistence verified: marker "${marker}" found in ${bufferData.length} bytes of buffer data`);

      // Cleanup
      ws.send(JSON.stringify({
        type: 'agent:kill',
        payload: { agentId: shellId },
      }));
      await waitForMessage(ws, 'agent:kill:ack', 15_000).catch(() => {});
    } finally {
      ws.close();
    }
  });

  test('agent:spawn with invalid projectId returns error', async () => {
    const ws = connectMtlsWs('127.0.0.1', satPort, identity);
    try {
      await waitForOpen(ws, 10_000);
      await waitForMessage(ws, 'snapshot', 10_000);

      // Try to spawn an agent in a non-existent project
      ws.send(JSON.stringify({
        type: 'agent:spawn',
        payload: { projectId: 'non-existent-project-id', prompt: 'test' },
      }));

      const error = await waitForMessage(ws, 'error', 10_000);
      expect(error.type).toBe('error');
      const errorPayload = error.payload as Record<string, unknown>;
      expect(errorPayload.message).toContain('project_not_found');
    } finally {
      ws.close();
    }
  });

  // The checks that minimal-test.spec.ts ran, with the limit it ran them under.
  test.describe('minimal-test checks', () => {
    test.describe.configure({ timeout: 120_000 });

    test('identity endpoint is accessible', async () => {
      const status = await getAnnexStatus(window);

      const response = await fetch(`http://127.0.0.1:${status.pairingPort || status.port}/api/v1/identity`);
      expect(response.ok).toBe(true);

      const body = await response.json();
      expect(body.fingerprint).toBeTruthy();
      expect(typeof body.fingerprint).toBe('string');
    });

    test('POST /pair on the plain pairing port is 410 update_required', async () => {
      const status = await getRawAnnexStatus(window);

      const stranger = generateTestIdentity();
      const reply = await plainPairingPortRequest('127.0.0.1', status.pairingPort, 'POST', '/pair', {
        pin: status.pin,
        publicKey: stranger.ed25519PublicKeyBase64,
      });
      expect(reply.status).toBe(410);
      expect(reply.body).toMatchObject({ error: 'update_required', message: expect.any(String) });
      expect(reply.body).not.toHaveProperty('token');

      const peers = await window.evaluate(async () => (window as any).clubhouse.annex.listPeers());
      expect(peers.some((p: { fingerprint: string }) => p.fingerprint === stranger.fingerprint)).toBe(false);
    });

    test('PIN pairing works over TLS on the main port, and the PIN is then replaced', async () => {
      const status = await getRawAnnexStatus(window);
      expect(status.tlsEnabled).toBe(true);

      const second = generateTestIdentity();
      const reply = await tryPairOverTls('127.0.0.1', status.port, status.pin, second);
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ mobileProtocolVersion: 1, pairingMode: 'persistent', fingerprint: status.fingerprint });
      expect(sameCertFingerprint(reply.body.tlsCertificateFingerprint, status.tlsCertificateFingerprint)).toBe(true);

      const after = await getRawAnnexStatus(window);
      expect(after.pin).not.toBe(status.pin);
    });

    test('brute-force lockout after wrong PINs', async () => {
      const status = await getRawAnnexStatus(window);
      const guesser = generateTestIdentity();

      try {
        // Send wrong PINs
        for (let i = 0; i < 5; i++) {
          const reply = await tryPairOverTls('127.0.0.1', status.port, '0000', guesser);
          // Should be 409 (wrong PIN) or 429 (rate limited)
          expect([409, 429]).toContain(reply.status);
        }

        // The next attempt should be rate-limited (429) even with the correct PIN
        const locked = await tryPairOverTls('127.0.0.1', status.port, status.pin, guesser);
        expect(locked.status).toBe(429);
      } finally {
        // Unlock pairing
        await window.evaluate(async () => {
          await (window as any).clubhouse.annex.unlockPairing();
        });
      }
    });

    test('annex experimental flag can be toggled', async () => {
      // Verify the experimental settings API works for the annex flag.
      // The nav button visibility in settings is gated behind isBetaBuild() +
      // an async useEffect, which is already exercised by full-demo.spec.ts.
      // Here we just verify the flag round-trips correctly.
      await window.evaluate(async () => {
        const w = window as any;
        const s = await w.clubhouse.app.getExperimentalSettings();
        await w.clubhouse.app.saveExperimentalSettings({ ...s, annex: true });
      });

      const after = await window.evaluate(async () => {
        return (window as any).clubhouse.app.getExperimentalSettings();
      });

      expect(after.annex).toBe(true);
    });
  });
});
