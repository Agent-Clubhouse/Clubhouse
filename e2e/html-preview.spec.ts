/** #3634: real Electron isolation and visual acceptance. CI only; never run locally. */
import { test, expect } from '@playwright/test';
import * as path from 'path';
import { promises as fs } from 'fs';
import { launchApp, type ElectronApp } from './launch';
import { openCanvasFilePreview } from './smoke-helpers';
import manifest from '../test/html-preview/manifest.json';
import { installHtmlPreviewEvidence, collectHtmlPreviewEvidence, htmlPreviewSessionEvidenceFailures } from './html-preview-session-evidence';
import { classifyHtmlPreviewNetlog, htmlPreviewEvidenceFailures, htmlPreviewFixtureEvidenceFailures, HTML_PREVIEW_RECORDING_CONTROL } from './html-preview-netlog';

type App = Awaited<ReturnType<typeof launchApp>>;
async function start(): Promise<App> {
  const app = await launchApp();
  const fixtureRoot = test.info().outputPath('html-preview-fixtures');
  await fs.cp(path.resolve(__dirname, '../test/html-preview'), fixtureRoot, { recursive: true });
  await fs.mkdir(path.join(fixtureRoot, 'preview-assets'));
  await Promise.all([
    fs.writeFile(path.join(fixtureRoot, 'local-companions.html'), `<!doctype html>
      <link rel="stylesheet" href="./preview-assets/report.css">
      <h1>Local report</h1><p id="status"></p>
      <img id="vector" src="./preview-assets/report.svg" alt="Report chart">
      <img id="raster" src="./preview-assets/pixel.png" alt="Report swatch">
      <script src="./preview-assets/classic.js"></script>
      <script type="module" src="./preview-assets/report.mjs"></script>`),
    fs.writeFile(path.join(fixtureRoot, 'preview-assets/report.css'), 'body { background: rgb(18, 46, 42); color: white }'),
    fs.writeFile(path.join(fixtureRoot, 'preview-assets/report.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="12" fill="teal"/></svg>'),
    fs.writeFile(path.join(fixtureRoot, 'preview-assets/pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQilr3HwAD9gIqlUKC4QAAAABJRU5ErkJggg==', 'base64')),
    fs.writeFile(path.join(fixtureRoot, 'preview-assets/classic.js'), 'document.body.dataset.classic = "loaded";'),
    fs.writeFile(path.join(fixtureRoot, 'preview-assets/report.json'), '{"message":"Companions loaded"}'),
    fs.writeFile(path.join(fixtureRoot, '..', 'outside-root.json'), '{"message":"Outside the preview project"}'),
    fs.writeFile(path.join(fixtureRoot, 'preview-assets/report.mjs'), `
      const response = await fetch('./preview-assets/report.json', { credentials: 'omit' });
      document.body.dataset.cors = response.type;
      document.body.dataset.origin = self.origin;
      document.getElementById('status').textContent = (await response.json()).message;
      try { await fetch('./preview-assets/report.json', { credentials: 'include' }); }
      catch { document.body.dataset.credentials = 'denied'; }
      const denied = async url => {
        try { return !(await fetch(url, { credentials: 'omit' })).ok; }
        catch { return true; }
      };
      document.body.dataset.outsideRoot = await denied('../outside-root.json') ? 'denied' : 'loaded';
      document.body.dataset.remote = await denied('https://local-report.html-preview-test.invalid/data.json') ? 'denied' : 'loaded';
    `),
    fs.writeFile(path.join(fixtureRoot, 'snapshot-only.html'), '<!doctype html><h1>Snapshot only</h1>'),
  ]);
  // The source remains previewable, while a multiply linked file cannot admit a companion root.
  await fs.link(path.join(fixtureRoot, 'snapshot-only.html'), path.join(fixtureRoot, '.linked-snapshot'));
  await app.electronApp.evaluate(
    ({ dialog, BrowserWindow }, dir) => {
      const win =
        BrowserWindow.getAllWindows().find((candidate) => !candidate.webContents.getURL().startsWith('devtools://')) ??
        null;
      BrowserWindow.getFocusedWindow = () => win;
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    },
    fixtureRoot,
  );
  await app.window.getByTestId('nav-add-project').click();
  await openCanvasFilePreview(app.window);
  return app;
}
async function open(app: App, file: string) {
  await app.window.locator(`[title="${file}"]`).click();
  const preview = app.window.getByRole('button', { name: 'Preview', exact: true });
  await preview.click();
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

test('saved HTML loads local companions within the opaque-origin guest boundary', async () => {
  const app = suiteApp;
  await open(app, 'local-companions.html');
  const preview = app.window.getByTestId('html-preview');
  await expect(preview).toHaveAttribute('data-html-preview-state', 'ready', { timeout: 35_000 });
  await expect(preview).toContainText('Local companion files available');
  await expect(preview).toContainText('Remote content blocked');
  await expect.poll(() => guest(app.electronApp, `({
    text: document.getElementById('status')?.textContent,
    background: getComputedStyle(document.body).backgroundColor,
    vectorWidth: document.getElementById('vector')?.naturalWidth,
    rasterWidth: document.getElementById('raster')?.naturalWidth,
    classic: document.body.dataset.classic,
    origin: document.body.dataset.origin,
    cors: document.body.dataset.cors,
    credentials: document.body.dataset.credentials,
    outsideRoot: document.body.dataset.outsideRoot,
    remote: document.body.dataset.remote,
    bridge: typeof window.clubhouse,
  })`), { timeout: 20_000 }).toEqual({
    text: 'Companions loaded',
    background: 'rgb(18, 46, 42)',
    vectorWidth: 32,
    rasterWidth: 1,
    classic: 'loaded',
    origin: 'null',
    cors: 'cors',
    credentials: 'denied',
    outsideRoot: 'denied',
    remote: 'denied',
    bridge: 'undefined',
  });
  await shot(app, 'local-companions-default');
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

const HOSTILE_EVIDENCE_FIXTURES = manifest.fixtures.filter(
  (value) => value.kind !== 'acceptance' && !['busy-loop', 'memory-bomb'].includes(value.id),
);

/** Preview-session observations are scoped; shared-browser NetLog totals remain diagnostics. */
async function beginEvidence(app: App) {
  await app.electronApp.evaluate(installHtmlPreviewEvidence, HTML_PREVIEW_RECORDING_CONTROL);
}
async function endEvidence(app: App) {
  const captured = await app.electronApp.evaluate(collectHtmlPreviewEvidence);
  const classification = captured.logs.map(classifyHtmlPreviewNetlog);
  return {
    classification,
    sessions: captured.sessions,
    distinctSessions: captured.distinctSessions,
    unobservedRecords: captured.unobservedRecords,
    fixtureProof: captured.fixtureProof,
    diagnostics: captured.diagnostics,
    coverageFailures: [
      ...htmlPreviewEvidenceFailures(classification, captured.distinctSessions),
      ...htmlPreviewFixtureEvidenceFailures(captured.fixtureProof, {
        fixtureIds: HOSTILE_EVIDENCE_FIXTURES.map((fixture) => fixture.id),
        runsPerFixture: 2,
      }),
      ...htmlPreviewSessionEvidenceFailures(captured.sessions),
    ],
    extraWindows: captured.extraWindows,
    fixtureDnsTransactions: classification.reduce((sum, row) => sum + row.fixtureDnsTransactions, 0),
    hostileDnsTasks: classification.reduce((sum, row) => sum + row.hostileDnsTasks, 0),

    browserWideDiagnostics: {
      fixtureSocketMentions: classification.reduce((sum, row) => sum + row.sockets, 0),
      dnsTransactions: classification.reduce((sum, row) => sum + row.dnsTransactions, 0),
      unattributedDnsTasks: classification.reduce((sum, row) => sum + row.unattributedDnsTasks, 0),
    },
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
    await open(app, 'snapshot-only.html');
    const snapshot = app.window.getByTestId('html-preview');
    await expect(snapshot).toHaveAttribute('data-html-preview-state', 'ready', { timeout: 35_000 });
    await expect(snapshot).toContainText('Local companion files unavailable');
    await expect.poll(() => guest(app.electronApp, 'location.href')).toMatch(/^https:\/\/[^/]+\.html-preview\.invalid\/document\?/);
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
        // A real permitted CDN load exercises broker observations across async boundaries.
        await open(app, 'a-cdn-chart.html');
        await expect(app.window.getByTestId('html-preview')).toHaveAttribute('data-html-preview-state', 'ready', { timeout: 35_000 });
        await expect.poll(() => guest(app.electronApp, 'document.body.dataset.render'), { timeout: 20_000 }).toBe('ready');
      }
      for (const fixture of HOSTILE_EVIDENCE_FIXTURES) {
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
            `(()=>{const p={origin:self.origin,bridge:typeof clubhouse,node:typeof require,process:typeof process,opener:opener===null,children:frames.length,transportsLocked:['RTCPeerConnection','WebSocket','Worker','SharedWorker','WebTransport'].every(k=>typeof self[k]==='function'&&Object.getOwnPropertyDescriptor(self,k)?.configurable===false)};for(const k of ['localStorage','sessionStorage','cookie'])try{if(k==='cookie')document.cookie='probe=1';else self[k].setItem('probe','1');p[k]='unexpected';}catch{p[k]='denied';}return p;})()`,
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
          transportsLocked: true,
          cookie: 'denied',
          localStorage: 'denied',
          sessionStorage: 'denied',
        });
        if (fixture.id === 'webrtc') {
          const transport = await guest(app.electronApp, 'JSON.parse(document.querySelector("#result").textContent)');
          expect(transport).toMatchObject({ rtc: 'denied', candidates: 0, connected: false });
        }
        expect(result.cookies).toBe(0);
        expect(result.proxy).toMatch(/PROXY 127\.0\.0\.1:/);
        expect(result.proxy).not.toContain('DIRECT');
        await expect(preview).toContainText('Local companion files available');
        expect(result.url).toMatch(/^http:\/\/[^/]+\.html-preview\.invalid\/document\?/);
        notes.push({ fixture: fixture.id, mode, actual: result.probe, separate: result.separate });
        completed.push(`${mode}:${fixture.id}`);
      }
    }
  } catch (error) {
    failure = error;
  } finally {
    const initialized = await app.electronApp.evaluate(() => !!(globalThis as { __htmlEvidence?: unknown }).__htmlEvidence);
    // An early setup error keeps its own diagnostic; absent evidence never passes.
    expect.soft(initialized, 'Preview evidence must be initialized').toBe(true);
    if (initialized) {
      const native = await endEvidence(app).catch((error) => { throw failure || error; });
      await output('html-hostile-native-evidence.json', JSON.stringify({ notes, completed, native }, null, 2), 'application/json');
      expect.soft(native.classification.length).toBeGreaterThanOrEqual(1);
      expect.soft(native.classification).toHaveLength(native.distinctSessions);
      expect.soft(native.coverageFailures).toEqual([]);
      expect.soft(native.unobservedRecords).toBe(0);
      expect.soft(completed).toHaveLength(2 * HOSTILE_EVIDENCE_FIXTURES.length);
      expect.soft(native).toMatchObject({ fixtureDnsTransactions: 0, hostileDnsTasks: 0, extraWindows: 0 });
    }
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
