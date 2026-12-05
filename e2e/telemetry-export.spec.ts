/**
 * E2E: telemetry export (docs/telemetry-otel-spec.md, Phase 1 and §6.8).
 *
 * Boots the webpack-built app with a destination pointing at a mock ingestion
 * server on 127.0.0.1, quits it through the normal before-quit path (which
 * awaits the telemetry flush), and checks what arrived: `clubhouse.app.sessions`,
 * the hand-built resource, and nothing that identifies the machine. Nothing here
 * sends beyond loopback.
 *
 * Seeded setups with `experimental: { telemetry: true }` are upgrades that
 * passed the old gate (flag, preview-eligible, consent) and keep exporting.
 * The old-consent + flag-off upgrade case is exercised end to end across two
 * launches below; older-build opt-out and stable-build Preview-off graduation
 * cases are covered by `src/main/telemetry/export-graduation.test.ts`.
 */
import { test, expect } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import selfsigned from 'selfsigned';
import { createDisposableProfile } from './app-profile';
import { launchApp } from './launch';
import { isNewLayout } from './layout';
import { assertRunLayout } from './smoke-helpers';

interface Received {
  url: string;
  contentType: string;
  body: string;
}

function startMockIngestion(tlsOptions?: { key: string; cert: string }) {
  const received: Received[] = [];
  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let buf = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') buf = zlib.gunzipSync(buf);
      const body = buf.toString('utf8');
      received.push({ url: req.url ?? '', contentType: String(req.headers['content-type'] ?? ''), body });
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/v2.1/track')) {
        let items = 1;
        try {
          const parsed = JSON.parse(body);
          items = Array.isArray(parsed) ? parsed.length : 1;
        } catch {
          items = body.split('\n').filter(Boolean).length;
        }
        res.end(JSON.stringify({ itemsReceived: items, itemsAccepted: items, errors: [] }));
      } else {
        res.end('{}');
      }
    });
  };
  const server = tlsOptions ? https.createServer(tlsOptions, handler) : http.createServer(handler);
  return new Promise<{ server: http.Server | https.Server; port: number; received: Received[] }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as net.AddressInfo).port, received });
    });
  });
}

async function quitAndWait(electronApp: Awaited<ReturnType<typeof launchApp>>['electronApp']): Promise<void> {
  // close() asks the app to quit, so before-quit runs and awaits the
  // telemetry flush (bounded at 3 s) before the process exits.
  await electronApp.close();
}

/** Whether the app's main process can encrypt with safeStorage (false on keyring-less Linux runners). */
async function secureStorageAvailable(electronApp: Awaited<ReturnType<typeof launchApp>>['electronApp']): Promise<boolean> {
  return electronApp.evaluate(({ safeStorage }) => safeStorage.isEncryptionAvailable());
}

/**
 * With encryption available, the Phase 1 plaintext secret must have moved to
 * telemetry-secret.bin and be gone from telemetry-settings.json. Without it,
 * by design the plaintext stays put (it is the only copy) and no secret file
 * is created.
 */
async function expectLegacySecretHandled(dir: string, encryption: boolean, azureEnabled: boolean): Promise<void> {
  const settingsText = await fs.promises.readFile(path.join(dir, 'telemetry-settings.json'), 'utf-8');
  const secretExists = fs.existsSync(path.join(dir, 'telemetry-secret.bin'));
  if (encryption) {
    expect(secretExists).toBe(true);
    expect(settingsText).not.toContain('InstrumentationKey');
    // Migrated to the multi-destination shape.
    expect(JSON.parse(settingsText).destinations.find((d: { id: string }) => d.id === 'azure')).toMatchObject({ enabled: azureEnabled });
  } else {
    expect(secretExists).toBe(false);
    expect(settingsText).toContain('InstrumentationKey');
  }
}

function expectNoMachineIdentifiers(received: Received[]): void {
  const all = received.map((r) => r.body).join('\n');
  expect(all).not.toContain(os.hostname());
  expect(all).not.toContain(os.homedir());
  expect(all).not.toContain('host.name');
  expect(all).not.toContain('process.command_args');
}

/** `isPreviewEligible` follows the opt-in instead of always being true (see e2e/stable-mode.spec.ts). */
const STABLE_BUILD = { CLUBHOUSE_TEST_STABLE_BUILD: '1' };

/** Saved by an earlier version: consent on record, a confirmed destination on, the developer destination confirmed. */
function upgradeSettings(port: number) {
  return {
    consentVersion: 1,
    sampleRate: 1,
    destinations: [
      {
        id: 'otlp', kind: 'otlp', enabled: true, level: 'standard', preset: 'all', confirmedHost: `127.0.0.1:${port}`,
        otlp: { endpoint: `http://127.0.0.1:${port}`, headerNames: [] as string[], temporality: 'cumulative' },
      },
      { id: 'framebriar', kind: 'framebriar', enabled: false, level: 'standard', preset: 'user_activity', confirmedHost: 'framebriar.invalid', framebriar: { userOff: false } },
    ],
  };
}

test.describe('Telemetry export', () => {
  test('OTLP: sends standard lifecycle/sessions, filters standard-only events after switching to errors, and exports renderer errors without message', async () => {
    const mock = await startMockIngestion();
    const { electronApp, window, userDataDir } = await launchApp({
      experimental: { telemetry: true },
      userDataFiles: {
        'telemetry-settings.json': {
          enabled: true,
          level: 'standard',
          sampleRate: 1,
          // Phase 1 file shape (plaintext destination) with consent recorded:
          // exercises the Phase 2 migration on startup.
          consentVersion: 1,
          destination: { kind: 'otlp', endpoint: `http://127.0.0.1:${mock.port}` },
        },
      },
    });
    try {
      await expect(window.locator('body')).toBeVisible();
      await assertRunLayout(window);
      const newLayout = await isNewLayout(window);

      const tracesBody = (items: Received[] = mock.received) => items.filter((r) => r.url === '/v1/traces').map((r) => r.body).join('\n');
      const logsBody = (items: Received[] = mock.received) => items.filter((r) => r.url === '/v1/logs').map((r) => r.body).join('\n');

      // Phase 3b (standard positive): startup ends on renderer-ready; wait for startup span and config snapshot.
      await expect.poll(() => tracesBody(), { timeout: 20_000 }).toContain('clubhouse.app.startup');
      await expect.poll(() => logsBody(), { timeout: 20_000 }).toContain('clubhouse.app.config_snapshot');

      // Switch the running OTLP destination to saved `errors` level via real settings IPC.
      // setFilter persists the setting and restarts the exporter, flushing the pre-transition
      // standard runtime (including clubhouse.app.sessions) before returning.
      const toErrors = await window.evaluate(() => window.clubhouse.telemetrySettings.setFilter('otlp', 'errors', 'all'));
      expect(toErrors.ok).toBe(true);
      expect(toErrors.status.running).toBe(true);
      expect(toErrors.status.destinations.find((d) => d.id === 'otlp')).toMatchObject({ enabled: true, level: 'errors', preset: 'all' });

      const settingsPath = path.join(userDataDir!, 'telemetry-settings.json');
      const savedAtErrors = JSON.parse(await fs.promises.readFile(settingsPath, 'utf-8'));
      expect(savedAtErrors.installId).toMatch(/^[0-9a-f-]{36}$/);
      expect(savedAtErrors.exportGraduation).toBe(1);
      expect(savedAtErrors.destinations.find((d: { id: string }) => d.id === 'otlp')).toMatchObject({ enabled: true, level: 'errors', preset: 'all' });
      if (process.platform !== 'win32') {
        expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o600);
      }

      // Distinguish pre-transition buffered signals: standard startup metrics/traces/logs are already flushed.
      const preTransition = mock.received.slice();
      const preMetrics = preTransition.filter((r) => r.url === '/v1/metrics');
      expect(preMetrics.length).toBeGreaterThan(0);
      const preMetricsBody = preMetrics.map((r) => r.body).join('\n');
      expect(preMetricsBody).toContain('clubhouse.app.sessions');
      expect(preMetricsBody).toContain('clubhouse.startup.kind');
      expect(preMetricsBody).toContain('service.instance.id');
      expect(preMetricsBody).toContain('clubhouse.install.id');
      expect(preMetricsBody).toContain(savedAtErrors.installId);
      // The resource names the shell this session runs: v2 is the new layout, legacy is classic.
      expect(preMetricsBody).toContain(`{"key":"clubhouse.ui.chrome","value":{"stringValue":"${newLayout ? 'v2' : 'legacy'}"}}`);
      expect(tracesBody(preTransition)).toContain('clubhouse.app.startup');
      expect(logsBody(preTransition)).toContain('clubhouse.app.config_snapshot');

      // Post-transition boundary: emit a real standard-only signal (saveTheme -> clubhouse.theme.changed
      // + clubhouse.settings.changed) and a real renderer exception (Phase 3a) while saved at `errors`.
      const errorsStartIdx = mock.received.length;
      await expect
        .poll(() => window.evaluate(() => window.clubhouse.telemetry.getState().then((s) => s.enabled)), { timeout: 15_000 })
        .toBe(true);
      await window.evaluate(() => window.clubhouse.app.saveTheme({ themeId: 'nord' }));
      await window.evaluate(() => {
        void Promise.reject(new TypeError('e2e-secret-renderer-message'));
      });

      // Wait for the live post-transition batch containing the renderer exception.
      await expect.poll(() => logsBody(mock.received.slice(errorsStartIdx)), { timeout: 20_000 }).toContain('clubhouse.exception');

      // Transition back to `standard` via real settings IPC: forces a full shutdown/flush of the
      // `errors`-level exporter so any buffered post-transition records would have been exported.
      const toStandard = await window.evaluate(() => window.clubhouse.telemetrySettings.setFilter('otlp', 'standard', 'all'));
      expect(toStandard.ok).toBe(true);
      expect(toStandard.status.running).toBe(true);
      expect(toStandard.status.destinations.find((d) => d.id === 'otlp')).toMatchObject({ enabled: true, level: 'standard', preset: 'all' });

      const errorsWindow = mock.received.slice(errorsStartIdx);
      const errorsLogs = logsBody(errorsWindow);
      expect(errorsLogs).toContain('clubhouse.exception');
      expect(errorsLogs).toContain('TypeError');
      expect(errorsLogs).toContain('clubhouse.window.kind');
      const errorsAll = errorsWindow.map((r) => r.body).join('\n');
      expect(errorsAll).not.toContain('e2e-secret-renderer-message');
      expect(errorsAll).not.toContain('clubhouse.theme.changed');
      expect(errorsAll).not.toContain('clubhouse.settings.changed');

      // Positive control back at `standard` + clean quit: proves the same real saveTheme IPC emits
      // standard-only events when allowed and preserves the clean shutdown span tree on quit.
      const standardResumeIdx = mock.received.length;
      await window.evaluate(() => window.clubhouse.app.saveTheme({ themeId: 'catppuccin-mocha' }));
      await quitAndWait(electronApp);

      for (const r of mock.received) expect(r.contentType).toContain('application/json');
      const postStandard = mock.received.slice(standardResumeIdx);
      expect(logsBody(postStandard)).toContain('clubhouse.theme.changed');
      expect(logsBody(postStandard)).toContain('clubhouse.settings.changed');
      expect(tracesBody(postStandard)).toContain('clubhouse.app.shutdown');

      const all = mock.received.map((r) => r.body).join('\n');
      expect(all).not.toContain('e2e-secret-renderer-message');
      expectNoMachineIdentifiers(mock.received);

      // The session record says this run ended cleanly.
      const session = JSON.parse(await fs.promises.readFile(path.join(userDataDir!, 'telemetry-session.json'), 'utf-8'));
      expect(session.clean).toBe(true);
    } finally {
      await electronApp.close().catch(() => {});
      mock.server.close();
      if (userDataDir) fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test('Azure Monitor: sends envelopes to the connection-string endpoint on quit', async () => {
    // The exporter upgrades every ingestion endpoint to HTTPS, so the mock
    // needs TLS; NODE_EXTRA_CA_CERTS is isolated to the child app process.
    const pems = selfsigned.generate([{ name: 'commonName', value: '127.0.0.1' }], {
      keySize: 2048,
      days: 1,
      algorithm: 'sha256',
      extensions: [{ name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] }],
    });
    const caDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-e2e-ca-'));
    const caFile = path.join(caDir, 'ca.pem');
    fs.writeFileSync(caFile, pems.cert);
    const mock = await startMockIngestion({ key: pems.private, cert: pems.cert });

    let launched: Awaited<ReturnType<typeof launchApp>> | undefined;
    try {
      launched = await launchApp({
        experimental: { telemetry: true },
        // Unpackaged-only override of the App Insights host allowlist (settings.ts)
        // plus child-scoped TLS CA trust without mutating parent process.env.
        env: {
          CLUBHOUSE_TELEMETRY_TEST_AZURE_HOST: `127.0.0.1:${mock.port}`,
          NODE_EXTRA_CA_CERTS: caFile,
        },
        userDataFiles: {
          'telemetry-settings.json': {
            enabled: true,
            level: 'standard',
            sampleRate: 1,
            consentVersion: 1,
            destination: {
              kind: 'azure',
              connectionString: `InstrumentationKey=00000000-0000-4000-8000-0000000000e2;IngestionEndpoint=https://127.0.0.1:${mock.port}/`,
            },
          },
        },
      });
      await expect(launched.window.locator('body')).toBeVisible();
      await assertRunLayout(launched.window);
      const encryption = await secureStorageAvailable(launched.electronApp);
      await quitAndWait(launched.electronApp);

      const tracks = mock.received.filter((r) => r.url.startsWith('/v2.1/track'));
      expect(tracks.length).toBeGreaterThan(0);
      const body = tracks.map((r) => r.body).join('\n');
      expect(body).toContain('clubhouse.app.sessions');
      expect(body).toContain('00000000-0000-4000-8000-0000000000e2');
      expectNoMachineIdentifiers(mock.received);
      // Only the configured endpoint's ingestion path was ever hit.
      for (const r of mock.received) expect(r.url.startsWith('/v2.1/track')).toBe(true);

      // The seeded file is the Phase 1 shape with a plaintext secret.
      await expectLegacySecretHandled(launched.userDataDir!, encryption, true);
    } finally {
      await launched?.electronApp.close().catch(() => {});
      mock.server.close();
      fs.rmSync(caDir, { recursive: true, force: true });
      if (launched?.userDataDir) fs.rmSync(launched.userDataDir, { recursive: true, force: true });
    }
  });

  test('Phase 1 file with the flag off: plaintext secret is still migrated, the destination ends up off, nothing exported', async () => {
    const mock = await startMockIngestion();
    const { electronApp, window, userDataDir } = await launchApp({
      experimental: { telemetry: false },
      userDataFiles: {
        'telemetry-settings.json': {
          enabled: true,
          level: 'standard',
          sampleRate: 1,
          destination: {
            kind: 'azure',
            connectionString: `InstrumentationKey=00000000-0000-4000-8000-0000000000e3;IngestionEndpoint=https://127.0.0.1:${mock.port}/`,
          },
        },
      },
    });
    try {
      await expect(window.locator('body')).toBeVisible();
      await assertRunLayout(window);
      const encryption = await secureStorageAvailable(electronApp);
      if (encryption) {
        // Migration runs after ready regardless of flags; wait for it.
        await expect.poll(() => fs.existsSync(path.join(userDataDir!, 'telemetry-secret.bin')), { timeout: 15_000 }).toBe(true);
      }
      await quitAndWait(electronApp);
      await expectLegacySecretHandled(userDataDir!, encryption, false);
      expect(mock.received).toEqual([]);
    } finally {
      await electronApp.close().catch(() => {});
      mock.server.close();
      if (userDataDir) fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test('upgrade with old consent and the flag off: zero requests, on this launch and the next', async () => {
    const mock = await startMockIngestion();
    const profile = createDisposableProfile({ label: 'telemetry-upgrade-flag-off' });
    let open: Awaited<ReturnType<typeof launchApp>> | undefined;
    try {
      const first = open = await launchApp({ profile, experimental: { telemetry: false }, userDataFiles: { 'telemetry-settings.json': upgradeSettings(mock.port) } });
      await expect(first.window.locator('body')).toBeVisible();
      expect(await first.window.evaluate(() => window.clubhouse.telemetrySettings.getStatus().then((s) => s.running))).toBe(false);
      await quitAndWait(first.electronApp);
      expect(mock.received).toEqual([]);

      const saved = JSON.parse(await fs.promises.readFile(path.join(profile.userDataDir, 'telemetry-settings.json'), 'utf-8'));
      expect(saved).toMatchObject({ consentVersion: 1, exportGraduation: 1 });
      expect(saved.destinations.filter((d: { enabled: boolean }) => d.enabled)).toEqual([]);
      expect(saved.destinations.find((d: { id: string }) => d.id === 'framebriar').framebriar.userOff).toBe(true);
      // Saved as the user left it, for a downgrade.
      expect(JSON.parse(await fs.promises.readFile(path.join(profile.userDataDir, 'experimental-settings.json'), 'utf-8')).telemetry).toBe(false);

      const second = open = await launchApp({ profile });
      await expect(second.window.locator('body')).toBeVisible();
      expect(await second.window.evaluate(() => window.clubhouse.telemetrySettings.getStatus().then((s) => s.running))).toBe(false);
      await quitAndWait(second.electronApp);
      expect(mock.received).toEqual([]);
    } finally {
      await open?.electronApp.close().catch(() => {});
      mock.server.close();
      profile.dispose();
    }
  });

  test('unreadable flag file: export pauses with zero requests, the file is kept, and Resume starts it', async () => {
    const mock = await startMockIngestion();
    const profile = createDisposableProfile({ label: 'telemetry-flag-unreadable' });
    const flagFile = path.join(profile.userDataDir, 'experimental-settings.json');
    fs.writeFileSync(flagFile, '{"telemetry": tru');
    let open: Awaited<ReturnType<typeof launchApp>> | undefined;
    try {
      const first = open = await launchApp({ profile, userDataFiles: { 'telemetry-settings.json': { ...upgradeSettings(mock.port), exportGraduation: 1 } } });
      await expect(first.window.locator('body')).toBeVisible();
      expect((await first.window.evaluate(() => window.clubhouse.telemetrySettings.getStatus())).exportPaused).toBe(true);
      await quitAndWait(first.electronApp);
      expect(mock.received).toEqual([]);
      expect(await fs.promises.readFile(`${flagFile}.unreadable`, 'utf-8')).toBe('{"telemetry": tru');
      const saved = JSON.parse(await fs.promises.readFile(path.join(profile.userDataDir, 'telemetry-settings.json'), 'utf-8'));
      expect(saved.exportSuspended).toBe('flag_unreadable');
      expect(saved.destinations.find((d: { id: string }) => d.id === 'otlp').enabled).toBe(true);

      const second = open = await launchApp({ profile });
      await expect(second.window.locator('body')).toBeVisible();
      const resumed = await second.window.evaluate(() => window.clubhouse.telemetrySettings.resume());
      expect(resumed.status.exportPaused).toBe(false);
      await quitAndWait(second.electronApp);
      expect(mock.received.length).toBeGreaterThan(0);
      expect(JSON.parse(await fs.promises.readFile(flagFile, 'utf-8')).telemetry).toBe(true);
    } finally {
      await open?.electronApp.close().catch(() => {});
      mock.server.close();
      profile.dispose();
    }
  });

  test('fresh install in a stable build: the section shows, nothing sends until the user opts in, and the opt-in lasts', async () => {
    const mock = await startMockIngestion();
    const profile = createDisposableProfile({ label: 'telemetry-stable-fresh' });
    const settingsFile = path.join(profile.userDataDir, 'telemetry-settings.json');
    const host = `127.0.0.1:${mock.port}`;
    let open: Awaited<ReturnType<typeof launchApp>> | undefined;
    try {
      const first = open = await launchApp({ profile, env: STABLE_BUILD });
      const w = first.window;
      expect(await w.evaluate(() => window.clubhouse.app.isPreviewEligible())).toBe(false);
      await w.locator('[data-testid="nav-settings"]').click();
      await w.getByRole('button', { name: 'Logging', exact: true }).click();
      await expect(w.locator('[data-testid="telemetry-settings"]')).toBeVisible({ timeout: 15_000 });

      const status = await w.evaluate(() => window.clubhouse.telemetrySettings.getStatus());
      expect(status.consentAccepted).toBe(false);
      expect(status.destinations.filter((d) => d.enabled)).toEqual([]);
      expect(status.destinations.find((d) => d.id === 'framebriar')?.userOff).toBe(false);
      expect(fs.existsSync(settingsFile)).toBe(false);

      await w.evaluate((endpoint) => window.clubhouse.telemetrySettings.saveOtlp({ endpoint, headers: [] }), `http://${host}`);
      const asked = await w.evaluate(() => window.clubhouse.telemetrySettings.setEnabled('otlp', true, {}));
      expect(asked).toMatchObject({ ok: false, reason: 'needs_confirmation', needs: ['consent', 'destination'] });
      expect(mock.received).toEqual([]);

      const confirmed = await w.evaluate((h) => window.clubhouse.telemetrySettings.setEnabled('otlp', true, { consent: true, host: h }), host);
      expect(confirmed.ok).toBe(true);
      await quitAndWait(first.electronApp);
      // Saved as true, so the next launch doesn't take this for an older build's opt-out.
      expect(JSON.parse(await fs.promises.readFile(path.join(profile.userDataDir, 'experimental-settings.json'), 'utf-8')).telemetry).toBe(true);
      expect(mock.received.map((r) => r.body).join('\n')).toContain('clubhouse.telemetry.enabled');

      mock.received.length = 0;
      const second = open = await launchApp({ profile, env: STABLE_BUILD });
      await expect(second.window.locator('body')).toBeVisible();
      await quitAndWait(second.electronApp);
      expect(mock.received.filter((r) => r.url === '/v1/metrics').map((r) => r.body).join('\n')).toContain('clubhouse.app.sessions');
      expect(JSON.parse(await fs.promises.readFile(settingsFile, 'utf-8')).destinations.find((d: { id: string }) => d.id === 'otlp').enabled).toBe(true);
    } finally {
      await open?.electronApp.close().catch(() => {});
      mock.server.close();
      profile.dispose();
    }
  });

  test('flag on but not enabled: nothing exported and no install id created', async () => {
    const { electronApp, window, userDataDir } = await launchApp({ experimental: { telemetry: true } });
    try {
      await expect(window.locator('body')).toBeVisible();
      await assertRunLayout(window);
      await quitAndWait(electronApp);
      expect(fs.existsSync(path.join(userDataDir!, 'telemetry-settings.json'))).toBe(false);
      expect(fs.existsSync(path.join(userDataDir!, '.clubhouse', 'telemetry'))).toBe(false);
    } finally {
      await electronApp.close().catch(() => {});
      if (userDataDir) fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
