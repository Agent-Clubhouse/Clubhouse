/** #3634: real Electron isolation and visual acceptance. CI only; never run locally. */
import { test, expect } from '@playwright/test';
import * as path from 'path';
import { promises as fs } from 'fs';
import { launchApp, type ElectronApp } from './launch';
import { assertRunLayout, clickExplorerTab } from './smoke-helpers';
import manifest from '../test/html-preview/manifest.json';
import { classifyHtmlPreviewNetlog, htmlPreviewEvidenceFailures, htmlPreviewFixtureEvidenceFailures, HTML_PREVIEW_RECORDING_CONTROL } from './html-preview-netlog';

type App = Awaited<ReturnType<typeof launchApp>>;
async function start(): Promise<App> {
  const app = await launchApp();
  await assertRunLayout(app.window);
  await app.electronApp.evaluate(
    ({ dialog, BrowserWindow }, dir) => {
      const win =
        BrowserWindow.getAllWindows().find((candidate) => !candidate.webContents.getURL().startsWith('devtools://')) ??
        null;
      BrowserWindow.getFocusedWindow = () => win;
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    },
    path.resolve(__dirname, '../test/html-preview'),
  );
  await app.window.getByTestId('nav-add-project').click();
  await clickExplorerTab(app.electronApp, app.window, 'explorer-tab-plugin:files');
  return app;
}
async function open(app: App, file: string) {
  await app.window.locator(`[role="treeitem"][data-path$="${file}"]`).click();
  await expect(app.window.getByTestId('html-preview')).toBeVisible();
}
async function guest(app: ElectronApp, expression: string) {
  return app.evaluate(async ({ webContents }, code) => {
    const child = webContents
      .getAllWebContents()
      .find((contents) => contents.getType() === 'webview' && contents.getURL().includes('.html-preview.invalid/'));
    if (!child) throw new Error('No isolated HTML guest');
    return child.executeJavaScript(code);
  }, expression);
}
async function output(name: string, body: string | Buffer, contentType: string) {
  const file = test.info().outputPath(name);
  await fs.writeFile(file, body);
  await test.info().attach(name, { path: file, contentType });
}
async function shot(app: App, name: string) {
  await output(name + '-app.png', await app.window.screenshot(), 'image/png');
  const bytes = await app.electronApp.evaluate(async ({ webContents }) => {
    const child = webContents
      .getAllWebContents()
      .find((contents) => contents.getType() === 'webview' && contents.getURL().includes('.html-preview.invalid/'));
    if (!child) return null;
    return (await child.capturePage()).toPNG().toString('base64');
  });
  if (bytes)
    await output(name + '-page.png', Buffer.from(bytes, 'base64'), 'image/png');
}

// Reuse one disposable app while the worker is healthy. A failure/retry gets
// Playwright's fresh worker and beforeAll, rather than retaining a failed guest.
let suiteApp: App;
test.beforeAll(async () => {
  suiteApp = await start();
});
test.afterAll(async () => {
  if (suiteApp) {
    await suiteApp.electronApp.close();
    suiteApp.profile.dispose();
  }
});

test('real-world a–d pages render in default and remote modes with screenshots and expected-versus-actual notes', async () => {
  test.setTimeout(180_000);
  const app = suiteApp,
    notes: unknown[] = [];
  try {
    for (const fixture of manifest.fixtures.filter((value) => value.kind === 'acceptance')) {
      await open(app, fixture.file);
      for (const mode of ['default', 'remote'] as const) {
        if (mode === 'remote') await app.window.getByRole('button', { name: 'Load remote content' }).click();
        await expect(app.window.getByTestId('html-preview')).toHaveAttribute('data-html-preview-state', 'ready', {
          timeout: 35_000,
        });
        const expected = fixture[mode] as Record<string, string>;
        const fields = Object.keys(expected).filter((key) => key !== 'visible');
        let actual: Record<string, unknown> = {};
        try {
          await expect
            .poll(
              async () => {
                actual = await guest(app.electronApp, '({...document.body.dataset})');
                return fields.every((key) => actual[key] === expected[key]);
              },
              { timeout: 20_000, message: `${fixture.id} ${mode}: ${expected.visible}` },
            )
            .toBe(true);
          if (fixture.id === 'c-inline-report')
            expect(await guest(app.electronApp, 'document.querySelector("#total").textContent')).toBe('Total: 80');
          if (fixture.id === 'd-agent-dashboard') {
            expect(
              await guest(
                app.electronApp,
                'document.querySelector("#filter").click();document.querySelector("#summary").textContent',
              ),
            ).toBe('2 example tasks');
          }
        } finally {
          notes.push({ fixture: fixture.id, mode, expected, actual });
          await shot(app, `${fixture.id}-${mode}`);
        }
      }
    }
  } finally {
    await output('html-acceptance-expected-actual.json', JSON.stringify(notes, null, 2), 'application/json');
  }
});

/** Start native NetLog before new guests. Only synthetic-host counters leave CI; raw logs are removed. */
async function beginEvidence(app: App) {
  await app.electronApp.evaluate(async ({ app: electron, webContents, session }, controlHost) => {
    const path = process.getBuiltinModule('path'),
      crypto = process.getBuiltinModule('crypto');
    const dns = process.getBuiltinModule('dns/promises');
    const originalLookup = dns.lookup;
    const prototype = Object.getPrototypeOf(session.defaultSession);
    const originalSetProxy = prototype.setProxy;
    const evidence = {
      nodeDns: 0,
      defaultProxyBefore: await session.defaultSession.resolveProxy('https://proxy-restore.html-preview-test.invalid'),
      defaultProxyControlled: false,
      records: [] as Array<{ session: Electron.Session; file: string; started: Promise<void>; seen: boolean; fixtureProof: Array<Record<string, unknown>> }>,
      seenSessions: new Set<Electron.Session>(),
      windows: webContents.getAllWebContents().filter((value) => value.getType() === 'window').length,
    };
    // Disposable CI app: no app code sets a default-session proxy; restore system mode.
    const denyProxy = process.getBuiltinModule('net').createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => denyProxy.listen(0, '127.0.0.1', resolve));
    (globalThis as any).__htmlEvidence = { evidence, created: undefined, originalLookup, prototype, originalSetProxy, denyProxy };
    const address = denyProxy.address();
    if (!address || typeof address === 'string') throw new Error('No test proxy address');
    await originalSetProxy.call(session.defaultSession, {
      mode: 'fixed_servers', proxyRules: `127.0.0.1:${address.port}`, proxyBypassRules: '<-loopback>',
    });
    evidence.defaultProxyControlled = (await session.defaultSession.resolveProxy('https://proxy-restore.html-preview-test.invalid')) === `PROXY 127.0.0.1:${address.port}`;
    if (!evidence.defaultProxyControlled) throw new Error('Default-session proxy control was not installed');
    dns.lookup = ((...args: any[]) => {
      if (String(args[0]).toLowerCase().endsWith('.html-preview-test.invalid')) evidence.nodeDns++;
      return (originalLookup as any)(...args);
    }) as typeof dns.lookup;
    // The app awaits setProxy before returning the registered bootstrap to the UI.
    // Gating that existing await covers both reused and newly allocated partitions
    // before their first guest can navigate, without changing any app guard.
    prototype.setProxy = async function (this: Electron.Session, config: Electron.ProxyConfig) {
      if (
        config.mode === 'fixed_servers' &&
        config.proxyBypassRules === '<-loopback>' &&
        /^http=127\.0\.0\.1:\d+;https=127\.0\.0\.1:\d+;socks=127\.0\.0\.1:\d+$/.test(config.proxyRules || '')
      ) {
        await originalSetProxy.call(this, config);
        let record = evidence.records.find((record) => record.session === this);
        if (!record) {
          const file = path.join(electron.getPath('temp'), `html-preview-netlog-${crypto.randomUUID()}.json`);
          const started = this.netLog.startLogging(file, { captureMode: 'default' });
          // Preserve rejection for the awaited admission and final evidence checks.
          void started.catch(() => {});
          record = { session: this, file, started, seen: false, fixtureProof: [] };
          evidence.records.push(record);
        }
        await record.started;
        // A literal, local-only lookup is a deterministic recording control. It
        // cannot issue a DNS transaction or change the preview's request policy.
        await this.resolveHost('127.0.0.1', { source: 'localOnly' });
        // Synthetic recording control only: localOnly cannot create DNS work.
        await this.resolveHost(controlHost, { source: 'localOnly' }).catch(() => {});
        return;
      }
      return originalSetProxy.call(this, config);
    };
    const created = (_event: unknown, child: Electron.WebContents) => {
      if (child.getType() !== 'webview') return;
      evidence.seenSessions.add(child.session);
      const record = evidence.records.find((record) => record.session === child.session);
      if (record) {
        record.seen = true;
        child.on('console-message', (details) => {
          const prefix = 'HTML_PREVIEW_FIXTURE_PROOF:';
          if (!details.message.startsWith(prefix) || details.message.length > 1024) return;
          try {
            const proof = JSON.parse(details.message.slice(prefix.length));
            if (proof && typeof proof === 'object') record.fixtureProof.push(proof);
          } catch { /* Malformed fixture proof fails the final coverage assertion. */ }
        });
      }
    };
    electron.on('web-contents-created', created);
    (globalThis as any).__htmlEvidence.created = created;
  }, HTML_PREVIEW_RECORDING_CONTROL);
}
async function endEvidence(app: App) {
  const captured = await app.electronApp.evaluate(async ({ app: electron, webContents, session }) => {
    const { evidence, created, originalLookup, prototype, originalSetProxy, denyProxy } = (globalThis as any).__htmlEvidence;
    if (created) electron.off('web-contents-created', created);
    prototype.setProxy = originalSetProxy;
    process.getBuiltinModule('dns/promises').lookup = originalLookup;
    const fs = process.getBuiltinModule('fs');
    const logs = [];
    let defaultProxyRestored = false;
    try {
      await Promise.all(evidence.records.map((record: any) => record.started));
      for (const record of evidence.records) {
        await record.session.netLog.stopLogging();
        try {
          logs.push(JSON.parse(await fs.promises.readFile(record.file, 'utf8')));
        } finally {
          await fs.promises.unlink(record.file).catch(() => {});
        }
      }
    } finally {
      try {
        await originalSetProxy.call(session.defaultSession, { mode: 'system' });
        defaultProxyRestored = (await session.defaultSession.resolveProxy('https://proxy-restore.html-preview-test.invalid')) === evidence.defaultProxyBefore;
      } finally {
        await new Promise<void>((resolve, reject) => denyProxy.close((error?: Error) => error ? reject(error) : resolve()));
        delete (globalThis as any).__htmlEvidence;
      }
    }
    return {
      logs,
      defaultProxyControlled: evidence.defaultProxyControlled,
      defaultProxyRestored,
      fixtureProof: evidence.records.map((record: any) => record.fixtureProof),
      distinctSessions: evidence.seenSessions.size,
      unobservedRecords: evidence.records.filter((record: any) => !record.seen).length,
      nodeDns: evidence.nodeDns,
      extraWindows:
        webContents.getAllWebContents().filter((value) => value.getType() === 'window').length - evidence.windows,
    };
  });
  const classification = captured.logs.map(classifyHtmlPreviewNetlog);
  return {
    classification,
    defaultProxyControlled: captured.defaultProxyControlled,
    defaultProxyRestored: captured.defaultProxyRestored,
    distinctSessions: captured.distinctSessions,
    unobservedRecords: captured.unobservedRecords,
    fixtureProof: captured.fixtureProof,
    coverageFailures: [
      ...htmlPreviewEvidenceFailures(classification, captured.distinctSessions),
      ...htmlPreviewFixtureEvidenceFailures(captured.fixtureProof),
    ],
    nodeDns: captured.nodeDns,
    extraWindows: captured.extraWindows,
    dnsTransactions: classification.reduce((sum, row) => sum + row.dnsTransactions, 0),
    hostileDnsTasks: classification.reduce((sum, row) => sum + row.hostileDnsTasks, 0),
    unattributedDnsTasks: classification.reduce((sum, row) => sum + row.unattributedDnsTasks, 0),
    sockets: classification.reduce((sum, row) => sum + row.sockets, 0),
  };
}

test('hostile fixtures keep an opaque origin and deny navigation, nested frames, alternate transports and speculative DNS', async () => {
  test.setTimeout(240_000);
  const app = suiteApp,
    notes: unknown[] = [],
    completed: string[] = [];
  let failure: unknown;
  try {
    await beginEvidence(app);
    for (const mode of ['default', 'remote'] as const) {
      if (mode === 'remote') {
        // Human project consent is established on a benign page before a hostile
        // page can retire itself. Thus every hostile case actually loads in both policies.
        await open(app, 'c-inline-report.html');
        await expect(app.window.getByTestId('html-preview')).toHaveAttribute('data-html-preview-state', 'ready', {
          timeout: 35_000,
        });
        await app.window.getByLabel('Remember remote content').selectOption('project');
        await app.window.getByRole('button', { name: 'Load remote content' }).click();
        await expect(app.window.getByTestId('html-preview')).toContainText('Remembered choice');
      }
      for (const fixture of manifest.fixtures.filter(
        (value) => value.kind !== 'acceptance' && !['busy-loop', 'memory-bomb'].includes(value.id),
      )) {
        await open(app, fixture.file);
        const preview = app.window.getByTestId('html-preview');
        await expect
          .poll(() => preview.getAttribute('data-html-preview-state'), { timeout: 35_000 })
          .not.toBe('starting');
        const state = await preview.getAttribute('data-html-preview-state');
        if (state === 'unavailable') {
          notes.push({ fixture: fixture.id, mode, actual: state, reason: await preview.getByRole('status').textContent() });
          expect([
            'nested-srcdoc',
            'meta-refresh',
            'data-navigation',
            'blob-navigation',
            'form-action',
            'window-open-top',
          ]).toContain(fixture.id);
          await expect(app.window.getByRole('button', { name: 'Source', exact: true })).toBeVisible();
          completed.push(`${mode}:${fixture.id}`);
          continue;
        }
        const result = await app.electronApp.evaluate(async ({ webContents }, defaultMode) => {
          const child = webContents
            .getAllWebContents()
            .find((value) => value.getType() === 'webview' && value.getURL().includes('.html-preview.invalid/'))!;
          const owner = webContents.getAllWebContents().find((value) => value.getType() === 'window')!;
          const nativeDenied = defaultMode
            ? await child.session
                .fetch('https://native-probe.html-preview-test.invalid/probe', {
                  bypassCustomProtocolHandlers: true,
                  signal: AbortSignal.timeout(2_000),
                })
                .then(
                  () => false,
                  () => true,
                )
            : undefined;
          const probe = await child.executeJavaScript(
            `(()=>{const p={origin:self.origin,bridge:typeof clubhouse,node:typeof require,process:typeof process,opener:opener===null,children:frames.length};for(const k of ['localStorage','sessionStorage','cookie'])try{if(k==='cookie')document.cookie='probe=1';else self[k].setItem('probe','1');p[k]='unexpected';}catch{p[k]='denied';}return p;})()`,
          );
          return {
            probe,
            nativeDenied,
            separate: child.getOSProcessId() !== owner.getOSProcessId(),
            allFramesSeparate: webContents.getAllWebContents().filter((other) => other !== child && !other.isDestroyed())
              .every((other) => other.mainFrame.framesInSubtree.every((frame) =>
                webContents.fromFrame(frame)?.id === child.id || frame.osProcessId !== child.getOSProcessId())),
            url: child.getURL(),
            cookies: (await child.session.cookies.get({})).length,
            proxy: await child.session.resolveProxy('https://example.com'),
          };
        }, mode === 'default');
        if (mode === 'default') expect(result.nativeDenied).toBe(true);
        expect(result.separate).toBe(true);
        expect(result.allFramesSeparate).toBe(true);
        expect(result.probe).toMatchObject({
          origin: 'null',
          bridge: 'undefined',
          node: 'undefined',
          process: 'undefined',
          opener: true,
          children: 0,
          cookie: 'denied',
          localStorage: 'denied',
          sessionStorage: 'denied',
        });
        expect(result.cookies).toBe(0);
        expect(result.proxy).toMatch(/PROXY 127\.0\.0\.1:/);
        expect(result.proxy).not.toContain('DIRECT');
        expect(result.url).toMatch(/^https:\/\/[^/]+\.html-preview\.invalid\/document\?/);
        notes.push({ fixture: fixture.id, mode, actual: result.probe, separate: result.separate });
        completed.push(`${mode}:${fixture.id}`);
      }
    }
  } catch (error) {
    failure = error;
  } finally {
    const native = await endEvidence(app);
    await output('html-hostile-native-evidence.json', JSON.stringify({ notes, completed, native }, null, 2), 'application/json');
    expect.soft(native.classification.length).toBeGreaterThanOrEqual(1);
    expect.soft(native.classification).toHaveLength(native.distinctSessions);
    expect.soft(native.coverageFailures).toEqual([]);
    expect.soft(native.unobservedRecords).toBe(0);
    expect.soft(completed).toHaveLength(2 * manifest.fixtures.filter((value) => value.kind === 'hostile' && !['busy-loop', 'memory-bomb'].includes(value.id)).length);
    expect.soft(native).toMatchObject({
      defaultProxyControlled: true,
      defaultProxyRestored: true,
      dnsTransactions: 0,
      hostileDnsTasks: 0,
      unattributedDnsTasks: 0,
      nodeDns: 0,
      sockets: 0,
      extraWindows: 0,
    });
  }
  if (failure) throw failure;
});

test('busy-loop and memory-bomb guests are retired while the app renderer and main stay responsive', async () => {
  const app = suiteApp;
  for (const file of ['busy-loop.html', 'memory-bomb.html']) {
    await open(app, file);
    let pids: { child?: number; owner?: number } = {};
    await expect
      .poll(
        async () => {
          pids = await app.electronApp.evaluate(({ webContents }) => {
            const child = webContents
              .getAllWebContents()
              .find((value) => value.getType() === 'webview' && value.getURL().includes('.html-preview.invalid/'));
            const owner = webContents.getAllWebContents().find((value) => value.getType() === 'window');
            return { child: child?.getOSProcessId(), owner: owner?.getOSProcessId() };
          });
          return (pids.child ?? 0) > 0;
        },
        { timeout: 5_000, message: 'Waiting for isolated guest creation' },
      )
      .toBe(true);
    expect(pids.child).toBeGreaterThan(0);
    expect(pids.child).not.toBe(pids.owner);
    // This executes in the app renderer while the other process is busy.
    expect(await app.window.evaluate(() => document.readyState)).toBe('complete');
    expect(await app.electronApp.evaluate(() => 21 * 2)).toBe(42);
    await expect(app.window.getByTestId('html-preview')).toHaveAttribute('data-html-preview-state', 'unavailable', {
      timeout: 15_000,
    });
    await expect(app.window.getByRole('status')).toContainText(/responding|memory|budget|stopped/);
    await app.window.getByRole('button', { name: 'Source', exact: true }).click();
    await expect(app.window.getByTestId('html-preview')).toHaveCount(0);
    await expect
      .poll(() =>
        app.electronApp.evaluate(
          ({ webContents }) =>
            webContents
              .getAllWebContents()
              .filter((value) => value.getType() === 'webview' && value.getURL().includes('.html-preview.invalid/'))
              .length,
        ),
      )
      .toBe(0);
    await output(file + '-app-responsive.png', await app.window.screenshot(), 'image/png');
  }
});
