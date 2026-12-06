/**
 * Annex V2 Lifecycle E2E Tests
 *
 * Full dual-instance lifecycle: connect → snapshot → disconnect → reconnect.
 * Tests the happy path of the remote control protocol.
 *
 * It also holds the single-app startup checks that annex-v2/minimal-test.spec.ts
 * ran in a launch of its own (#4717): the first paint, the preload API, the
 * enabled server's status, the identity endpoint, PIN pairing and the flag
 * round trip. The controller instance is never touched by this file's setup,
 * so its first paint is still the first thing checked. The two negative checks
 * from that file (plain-port pairing, wrong-PIN lockout) are in
 * error-handling.spec.ts.
 */
import { test, expect } from '@playwright/test';
import WebSocket from 'ws';
import { launchDual, cleanupDual, type DualInstanceHandles } from './dual-launch';
import {
  enableAnnexViaPreload,
  getAnnexStatus,
  getRawAnnexStatus,
  pairOverTls,
  sameCertFingerprint,
  tryPairOverTls,
  connectWs,
  waitForOpen,
  waitForMessage,
} from './helpers';
import { generateTestIdentity, type TestIdentity } from './tls-test-utils';

/** Connect over mTLS with the paired controller's certificate. */
async function connectControllerWs(host: string, port: number, identity: TestIdentity): Promise<WebSocket> {
  const ws = connectWs(host, port, identity);
  await waitForOpen(ws, 10_000);
  return ws;
}

let handles: DualInstanceHandles;
let controller: TestIdentity;
let satPort: number;

test.setTimeout(300_000);

test.beforeAll(async () => {
  handles = await launchDual();

  // Enable Annex on the satellite
  await enableAnnexViaPreload(handles.satellite.window);
  const satStatus = await getAnnexStatus(handles.satellite.window);
  satPort = satStatus.port;

  expect(satStatus.advertising).toBe(true);
  expect(satPort).toBeGreaterThan(0);

  // Pair controller with satellite over TLS; its certificate is pinned
  controller = generateTestIdentity();
  const pairResult = await pairOverTls('127.0.0.1', satPort, satStatus.pin, controller);
  expect(pairResult.fingerprint).toBeTruthy();
});

test.afterAll(async () => {
  if (handles) await cleanupDual(handles);
});

test.describe('startup', () => {
  // The controller is only launched by beforeAll: nothing has touched it, so this is its first paint.
  test('app renders UI (not blank screen)', async () => {
    const { window } = handles.controller;
    const root = window.locator('#root');
    await expect(root).toBeVisible({ timeout: 5_000 });
    const titleBar = window.locator('[data-testid="title-bar"]');
    await expect(titleBar).toBeVisible({ timeout: 5_000 });
    await expect(titleBar).toHaveText(/\S/, { timeout: 5_000 });
    const childCount = await root.evaluate((el) => el.children.length);
    expect(childCount).toBeGreaterThan(0);
  });

  test('annex preload API is available', async () => {
    const hasAnnex = await handles.controller.window.evaluate(() => {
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

  test('the enabled annex server returns status with a PIN', async () => {
    const status = await getRawAnnexStatus(handles.satellite.window);
    expect(status.advertising).toBe(true);
    expect(status.port).toBeGreaterThan(0);
    expect(status.pin).toBeTruthy();
    expect(typeof status.pin).toBe('string');
    expect(status.pin.length).toBeGreaterThanOrEqual(4);
  });

  test('identity endpoint is accessible', async () => {
    const status = await getAnnexStatus(handles.satellite.window);

    const response = await fetch(`http://127.0.0.1:${status.pairingPort || status.port}/api/v1/identity`);
    expect(response.ok).toBe(true);

    const identity = await response.json();
    expect(identity.fingerprint).toBeTruthy();
    expect(typeof identity.fingerprint).toBe('string');
  });

  test('PIN pairing works over TLS on the main port, and the PIN is then replaced', async () => {
    const status = await getRawAnnexStatus(handles.satellite.window);
    expect(status.tlsEnabled).toBe(true);

    const identity = generateTestIdentity();
    const reply = await tryPairOverTls('127.0.0.1', status.port, status.pin, identity);
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ mobileProtocolVersion: 1, pairingMode: 'persistent', fingerprint: status.fingerprint });
    expect(sameCertFingerprint(reply.body.tlsCertificateFingerprint, status.tlsCertificateFingerprint)).toBe(true);

    const after = await getRawAnnexStatus(handles.satellite.window);
    expect(after.pin).not.toBe(status.pin);
  });

  test('annex experimental flag can be toggled', async () => {
    // Round trip through the experimental settings API. The settings nav button
    // is gated behind isBetaBuild() and an async effect that full-demo.spec.ts exercises.
    const { window } = handles.satellite;
    await window.evaluate(async () => {
      const w = window as any;
      const s = await w.clubhouse.app.getExperimentalSettings();
      await w.clubhouse.app.saveExperimentalSettings({ ...s, annex: true });
    });

    const after = await window.evaluate(async () => (window as any).clubhouse.app.getExperimentalSettings());
    expect(after.annex).toBe(true);
  });
});

test.describe('lifecycle', () => {
  test('connect → snapshot → disconnect → reconnect', async () => {
    // 1. Connect via WebSocket
    const ws1 = await connectControllerWs('127.0.0.1', satPort, controller);

    // 2. Receive snapshot
    const snapshot = await waitForMessage(ws1, 'snapshot', 15_000);
    expect(snapshot.type).toBe('snapshot');
    expect(snapshot.payload).toBeDefined();
    const payload = snapshot.payload as Record<string, unknown>;
    expect(payload.protocolVersion).toBe(2);

    // 3. Disconnect
    ws1.close();
    await new Promise((r) => setTimeout(r, 1_000));

    // Verify server shows 0 connections
    const statusAfterDisconnect = await getAnnexStatus(handles.satellite.window);
    expect(statusAfterDisconnect.connectedCount).toBe(0);

    // 4. Reconnect
    const ws2 = await connectControllerWs('127.0.0.1', satPort, controller);
    const snapshot2 = await waitForMessage(ws2, 'snapshot', 15_000);
    expect(snapshot2.type).toBe('snapshot');
    expect((snapshot2.payload as any).protocolVersion).toBe(2);

    // Verify server shows 1 connection
    const statusAfterReconnect = await getAnnexStatus(handles.satellite.window);
    expect(statusAfterReconnect.connectedCount).toBe(1);

    ws2.close();
  });

  test('multiple sequential operations', async () => {
    // Connect
    const ws = await connectControllerWs('127.0.0.1', satPort, controller);
    const snapshot = await waitForMessage(ws, 'snapshot', 15_000);
    expect(snapshot.type).toBe('snapshot');

    // PTY resize (should not error even if no PTY is running)
    ws.send(JSON.stringify({
      type: 'pty:resize',
      payload: { agentId: 'nonexistent', cols: 120, rows: 40 },
    }));

    // Give server time to process
    await new Promise((r) => setTimeout(r, 500));

    // Disconnect
    ws.close();
    await new Promise((r) => setTimeout(r, 500));

    const status = await getAnnexStatus(handles.satellite.window);
    expect(status.connectedCount).toBe(0);
  });
});
