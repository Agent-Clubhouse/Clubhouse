/**
 * E2E container & host-sender guard probe (#4939, child issues 1 & 2).
 *
 * Proves the per-plugin-origin out-of-process iframe (OOPIF) container and
 * main-side `assertHostSender` boundary on real Electron across Linux, macOS
 * and Windows in CI:
 *   1. Distinct OS PID from the app renderer (and between distinct plugin origins)
 *   2. `window.clubhouse`, `require` and `process` are undefined (no preload in subframes)
 *   3. One-shot MessagePort relay (main -> preload -> host -> runtime iframe) echo round-trip
 *   4. Runtime frame renders into a same-origin sibling surface frame (sharing module state)
 *   5. Strict CSP response header is enforced (blocks eval, inline script, outbound fetch)
 *   6. Real OOPIF subframe is refused across host IPC namespaces (both step 2
 *      and step 2b namespaces), while existing built-in host flows in the app
 *      window continue to work
 *
 * Runs behind `CLUBHOUSE_TEST_PLUGIN_ISOLATION_PROBE=1` (dormant in production
 * and all other specs). CI only; never run locally.
 */
import { test, expect } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createDisposableProfile } from './app-profile';
import { launchApp } from './launch';

const PROBE_PORT_CHANNEL = 'clubhouse-test:plugin-isolation-probe-port';
const PROBE_GLOBAL = '__clubhouseTestPluginIsolationProbe';

test('proves OOPIF distinct PID, absent preload bridge, one-shot port echo, sibling rendering, and CSP enforcement', async () => {
  const testInfo = test.info();
  const { electronApp, window, profile } = await launchApp({
    env: { CLUBHOUSE_TEST_PLUGIN_ISOLATION_PROBE: '1' },
  });

  try {
    expect(window.url().startsWith('file://')).toBe(true);

    // 1. Mount runtime A, same-origin sibling surface A, and distinct-origin runtime B.
    const readyState = await window.evaluate((portChannel) => {
      return new Promise<{
        runtimeAOrigin: string;
        surfaceAHost: string;
        runtimeBOrigin: string;
      }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for probe frames to load')), 15_000);

        const host = document.createElement('div');
        host.id = 'plugin-isolation-probe-host';
        host.style.cssText = 'position:fixed;bottom:0;right:0;width:240px;height:120px;opacity:0.01;pointer-events:none;';

        const runtimeA = document.createElement('iframe');
        runtimeA.src = 'clubhouse-plugin-sandbox://probe-plugin-a/runtime.html';
        const surfaceA = document.createElement('iframe');
        surfaceA.src = 'clubhouse-plugin-sandbox://probe-plugin-a/surface.html';
        const runtimeB = document.createElement('iframe');
        runtimeB.src = 'clubhouse-plugin-sandbox://probe-plugin-b/runtime.html';

        let runtimeAOrigin: string | null = null;
        let surfaceAHost: string | null = null;
        let runtimeBOrigin: string | null = null;
        let portRelayed = false;
        let resolvePortReady: (() => void) | null = null;
        let portReadyDone = false;

        const portReadyPromise = new Promise<void>((res) => {
          resolvePortReady = () => {
            portReadyDone = true;
            res();
          };
        });

        const maybeDone = () => {
          if (runtimeAOrigin && surfaceAHost && runtimeBOrigin) {
            clearTimeout(timer);
            resolve({ runtimeAOrigin, surfaceAHost, runtimeBOrigin });
          }
        };

        window.addEventListener('message', (event) => {
          // One-shot relay from preload (mainFrame) -> runtimeA iframe (exact origin).
          if (event.source === window && event.data && event.data.type === portChannel) {
            const port = event.ports && event.ports[0];
            if (!port || portRelayed || !runtimeA.contentWindow) return;
            portRelayed = true;
            runtimeA.contentWindow.postMessage(
              { type: 'clubhouse-probe-port' },
              'clubhouse-plugin-sandbox://probe-plugin-a',
              [port],
            );
            return;
          }

          if (
            event.source === runtimeA.contentWindow &&
            event.origin === 'clubhouse-plugin-sandbox://probe-plugin-a'
          ) {
            if (event.data?.type === 'clubhouse-probe-runtime-ready') {
              runtimeAOrigin = event.origin;
              maybeDone();
            } else if (event.data?.type === 'clubhouse-probe-port-ready') {
              resolvePortReady?.();
            }
          } else if (
            event.source === surfaceA.contentWindow &&
            event.origin === 'clubhouse-plugin-sandbox://probe-plugin-a' &&
            event.data?.type === 'clubhouse-probe-surface-ready'
          ) {
            surfaceAHost = event.data.host;
            maybeDone();
          } else if (
            event.source === runtimeB.contentWindow &&
            event.origin === 'clubhouse-plugin-sandbox://probe-plugin-b' &&
            event.data?.type === 'clubhouse-probe-runtime-ready'
          ) {
            runtimeBOrigin = event.origin;
            maybeDone();
          }
        });

        (window as unknown as Record<string, unknown>).__probeHost = {
          waitForPortReady: () => {
            if (portReadyDone) return Promise.resolve();
            return new Promise<void>((res, rej) => {
              const portTimer = setTimeout(() => rej(new Error('Timed out waiting for one-shot port relay')), 10_000);
              portReadyPromise.then(() => {
                clearTimeout(portTimer);
                res();
              });
            });
          },
        };

        host.appendChild(runtimeA);
        host.appendChild(surfaceA);
        host.appendChild(runtimeB);
        document.body.appendChild(host);
      });
    }, PROBE_PORT_CHANNEL);

    expect(readyState).toEqual({
      runtimeAOrigin: 'clubhouse-plugin-sandbox://probe-plugin-a',
      surfaceAHost: 'probe-plugin-a',
      runtimeBOrigin: 'clubhouse-plugin-sandbox://probe-plugin-b',
    });

    // 2. Inspect OS PIDs + WebFrameMain sender shape in main, then mint the one-shot echo port.
    const processProof = await electronApp.evaluate(async ({ BrowserWindow, webContents }, globalKey) => {
      const win = BrowserWindow.getAllWindows().find(
        (candidate) => !candidate.webContents.getURL().startsWith('devtools://'),
      );
      if (!win) throw new Error('Main renderer window not found');

      const mainFrame = win.webContents.mainFrame;
      const rendererPid = mainFrame.osProcessId;
      const frames = mainFrame.framesInSubtree;

      const findFrame = (url: string) => frames.find((f) => f.url === url);
      const runtimeA = findFrame('clubhouse-plugin-sandbox://probe-plugin-a/runtime.html');
      const surfaceA = findFrame('clubhouse-plugin-sandbox://probe-plugin-a/surface.html');
      const runtimeB = findFrame('clubhouse-plugin-sandbox://probe-plugin-b/runtime.html');

      if (!runtimeA || !surfaceA || !runtimeB) {
        throw new Error(`Missing probe frames; saw: ${frames.map((f) => f.url).join(', ')}`);
      }

      const probe = (globalThis as unknown as Record<string, { mintEchoPort: (id: number, pluginId: string) => boolean }>)[globalKey];
      if (!probe) throw new Error('Plugin isolation probe seam was not installed');
      const minted = probe.mintEchoPort(win.webContents.id, 'probe-plugin-a');

      return {
        platform: process.platform,
        rendererPid,
        runtimeAPid: runtimeA.osProcessId,
        surfaceAPid: surfaceA.osProcessId,
        runtimeBPid: runtimeB.osProcessId,
        minted,
        senderShape: {
          runtimeAIsMainFrame: runtimeA === mainFrame,
          runtimeAParentIsMainFrame: runtimeA.parent === mainFrame,
          runtimeATopIsMainFrame: runtimeA.top === mainFrame,
          runtimeAOrigin: runtimeA.origin,
          runtimeAWebContentsMatchesOwner: webContents.fromFrame(runtimeA)?.id === win.webContents.id,
          ownerWebContentsType: win.webContents.getType(),
        },
      };
    }, PROBE_GLOBAL);

    expect(processProof.minted).toBe(true);
    expect(processProof.rendererPid).toBeGreaterThan(0);
    expect(processProof.runtimeAPid).toBeGreaterThan(0);
    expect(processProof.runtimeBPid).toBeGreaterThan(0);
    // Distinct OS PID from the app renderer for both plugin origins.
    expect(processProof.runtimeAPid).not.toBe(processProof.rendererPid);
    expect(processProof.runtimeBPid).not.toBe(processProof.rendererPid);
    // Distinct OS PID between two different plugin origins.
    expect(processProof.runtimeBPid).not.toBe(processProof.runtimeAPid);
    // Same-origin runtime + sibling surface share one plugin process.
    expect(processProof.surfaceAPid).toBe(processProof.runtimeAPid);
    // Subframe sender-shape proof (informs step 2 assertHostSender).
    expect(processProof.senderShape).toEqual({
      runtimeAIsMainFrame: false,
      runtimeAParentIsMainFrame: true,
      runtimeATopIsMainFrame: true,
      runtimeAOrigin: 'clubhouse-plugin-sandbox://probe-plugin-a',
      runtimeAWebContentsMatchesOwner: true,
      ownerWebContentsType: 'window',
    });

    // 3. Wait for the one-shot MessagePort handoff to finish inside runtimeFrameA.
    await window.evaluate(() => {
      const host = (window as unknown as Record<string, { waitForPortReady: () => Promise<void> }>).__probeHost;
      return host.waitForPortReady();
    });

    // 4. Verify absent bridge, CSP enforcement, port echo round-trip, and sibling surface rendering.
    const runtimeProof = await electronApp.evaluate(async ({ BrowserWindow }, globalKey) => {
      const win = BrowserWindow.getAllWindows().find(
        (candidate) => !candidate.webContents.getURL().startsWith('devtools://'),
      );
      if (!win) throw new Error('Main renderer window not found');

      const frames = win.webContents.mainFrame.framesInSubtree;
      const runtimeA = frames.find((f) => f.url === 'clubhouse-plugin-sandbox://probe-plugin-a/runtime.html')!;
      const surfaceA = frames.find((f) => f.url === 'clubhouse-plugin-sandbox://probe-plugin-a/surface.html')!;
      const runtimeB = frames.find((f) => f.url === 'clubhouse-plugin-sandbox://probe-plugin-b/runtime.html')!;

      const envA = await runtimeA.executeJavaScript('window.__probeRuntime.getEnv()');
      const envB = await runtimeB.executeJavaScript('window.__probeRuntime.getEnv()');
      const cspA = await runtimeA.executeJavaScript('window.__probeRuntime.runCspChecks()');
      const echoReply = await runtimeA.executeJavaScript(
        'window.__probeRuntime.echoViaPort({ ping: "hello-isolated-broker", seq: 1 })',
      );
      const mountResult = await runtimeA.executeJavaScript('window.__probeRuntime.mountIntoSiblingSurface()');

      const surfaceClick1 = await surfaceA.executeJavaScript(`(() => {
        const btn = document.getElementById('probe-btn');
        btn.click();
        return {
          text: document.getElementById('probe-btn').textContent,
          count: document.getElementById('surface-root').dataset.count,
          clubhouseType: typeof window.clubhouse,
          requireType: typeof globalThis.require,
        };
      })()`);
      const surfaceClick2 = await surfaceA.executeJavaScript(`(() => {
        document.getElementById('probe-btn').click();
        return {
          text: document.getElementById('probe-btn').textContent,
          count: document.getElementById('surface-root').dataset.count,
        };
      })()`);
      const moduleCountAfterClicks = await runtimeA.executeJavaScript('window.__probeRuntime.getModuleClickCount()');

      const probe = (globalThis as unknown as Record<string, { closeAllPorts: () => void }>)[globalKey];
      probe?.closeAllPorts();

      return {
        envA,
        envB,
        cspA,
        echoReply,
        mountResult,
        surfaceClick1,
        surfaceClick2,
        moduleCountAfterClicks,
      };
    }, PROBE_GLOBAL);

    await testInfo.attach('plugin-isolation-probe.json', {
      body: JSON.stringify({ processProof, runtimeProof }, null, 2),
      contentType: 'application/json',
    });

    // No window.clubhouse, no require, no process, no preload, no parent DOM access.
    expect(runtimeProof.envA).toEqual({
      origin: 'clubhouse-plugin-sandbox://probe-plugin-a',
      host: 'probe-plugin-a',
      clubhouseType: 'undefined',
      requireType: 'undefined',
      processType: 'undefined',
      parentDocBlocked: true,
      hasPort: true,
      portRelayCount: 1,
    });
    expect(runtimeProof.envB).toMatchObject({
      origin: 'clubhouse-plugin-sandbox://probe-plugin-b',
      clubhouseType: 'undefined',
      requireType: 'undefined',
      processType: 'undefined',
      parentDocBlocked: true,
    });

    // CSP response header enforced.
    expect(runtimeProof.cspA.evalBlocked).toBe(true);
    expect(runtimeProof.cspA.inlineScriptRan).toBe(false);
    expect(runtimeProof.cspA.connectBlocked).toBe(true);
    expect(runtimeProof.cspA.cspViolations.length).toBeGreaterThanOrEqual(2);

    // One-shot MessagePort echo round-trip bound to plugin identity in main.
    expect(runtimeProof.echoReply).toEqual({
      echo: { ping: 'hello-isolated-broker', seq: 1 },
      boundPluginId: 'probe-plugin-a',
    });

    // Same-origin sibling surface rendering shares runtime module state while blocking cross-origin sibling.
    expect(runtimeProof.mountResult).toEqual({
      mounted: true,
      sameOrigin: true,
      ownerDocDiffersFromRuntimeDoc: true,
      crossOriginSiblingBlocked: true,
      initialCount: 0,
    });
    expect(runtimeProof.surfaceClick1).toEqual({
      text: 'clicks:1',
      count: '1',
      clubhouseType: 'undefined',
      requireType: 'undefined',
    });
    expect(runtimeProof.surfaceClick2).toEqual({
      text: 'clicks:2',
      count: '2',
    });
    expect(runtimeProof.moduleCountAfterClicks).toBe(2);

    // 5. Prove real built-in host IPC flows keep working from the app window,
    //    while the real OOPIF subframe is refused across host IPC namespaces.
    const hostFlowProof = await window.evaluate(async () => {
      const api = (window as unknown as {
        clubhouse: {
          plugin: { isSafeModeActive: () => Promise<boolean> };
          agent: { getOrchestrators: () => Promise<Array<{ id: string }>> };
          marketplace: { getMarketplaceSettings: () => Promise<{ showBetaPlugins: boolean }> };
          pty: { getBuffer: (id: string) => Promise<string> };
          app: { getVersion: () => Promise<string> };
          project: { list: () => Promise<unknown[]> };
          window: { listPopouts: () => Promise<unknown[]> };
          actions: { list: () => Promise<unknown[]> };
          groupProject: { list: () => Promise<unknown[]> };
          mcpBinding: { getBindings: () => Promise<unknown[]> };
          settings: { get: (key: string) => Promise<unknown> };
        };
      }).clubhouse;
      const [
        safeModeActive,
        orchestrators,
        marketplaceSettings,
        emptyBuffer,
        appVersion,
        projects,
        popouts,
        actions,
        groupProjects,
        bindings,
        clipboardSettings,
      ] = await Promise.all([
        api.plugin.isSafeModeActive(),
        api.agent.getOrchestrators(),
        api.marketplace.getMarketplaceSettings(),
        api.pty.getBuffer('probe-nonexistent-id'),
        api.app.getVersion(),
        api.project.list(),
        api.window.listPopouts(),
        api.actions.list(),
        api.groupProject.list(),
        api.mcpBinding.getBindings(),
        api.settings.get('clipboard'),
      ]);
      return {
        safeModeActive,
        orchestratorCount: Array.isArray(orchestrators) ? orchestrators.length : -1,
        hasBetaSetting: typeof marketplaceSettings?.showBetaPlugins === 'boolean',
        emptyBuffer,
        hasAppVersion: typeof appVersion === 'string' && appVersion.length > 0,
        projectsIsArray: Array.isArray(projects),
        popoutsIsArray: Array.isArray(popouts),
        actionsIsArray: Array.isArray(actions),
        groupProjectsIsArray: Array.isArray(groupProjects),
        bindingsIsArray: Array.isArray(bindings),
        hasClipboardSettings: typeof clipboardSettings === 'object' && clipboardSettings !== null,
      };
    });

    expect(hostFlowProof).toEqual({
      safeModeActive: false,
      orchestratorCount: expect.any(Number),
      hasBetaSetting: true,
      emptyBuffer: '',
      hasAppVersion: true,
      projectsIsArray: true,
      popoutsIsArray: true,
      actionsIsArray: true,
      groupProjectsIsArray: true,
      bindingsIsArray: true,
      hasClipboardSettings: true,
    });
    expect(hostFlowProof.orchestratorCount).toBeGreaterThan(0);

    const subframeGuardProof = await electronApp.evaluate(async ({ BrowserWindow }, globalKey) => {
      const win = BrowserWindow.getAllWindows().find(
        (candidate) => !candidate.webContents.getURL().startsWith('devtools://'),
      );
      if (!win) throw new Error('Main renderer window not found');

      const probe = (globalThis as unknown as Record<string, {
        invokeRecordedHandlerAsFrame: (
          channel: string,
          webContentsId: number,
          frameUrl: string,
          args?: unknown[],
        ) => Promise<{ ok: true; value: unknown } | { ok: false; error: string }>;
      }>)[globalKey];
      if (!probe) throw new Error('Plugin isolation probe seam was not installed');

      const mainUrl = win.webContents.mainFrame.url;
      const subframeUrl = 'clubhouse-plugin-sandbox://probe-plugin-a/runtime.html';
      const guardedChannels: ReadonlyArray<readonly [string, unknown[]]> = [
        ['plugin:safe-mode-active', []],
        ['marketplace:get-settings', []],
        ['file:read', ['probe-refused.txt']],
        ['pty:get-buffer', ['probe-nonexistent-id']],
        ['process:exec', [{ projectPath: '.', command: 'echo', args: ['hi'] }]],
        ['agent:get-orchestrators', []],
        ['app:get-version', []],
        ['project:list', []],
        ['git:info', ['.']],
        ['window:list-popouts', []],
        ['annex:get-status', []],
        ['annex-client:get-satellites', []],
        ['chat:get-runtime-settings', []],
        ['actions:list', []],
        ['dispatcher:get', []],
        ['group-project:list', []],
        ['mcp-binding:get-bindings', []],
        ['managed:list-templates', []],
        ['scribe:get-overview', []],
        ['settings:clipboard:get', []],
        ['html-preview:permissions', []],
        ['feedback:get-status', []],
        ['telemetry-settings:get-status', []],
        ['goobers:get-state', []],
      ];

      const mainFrameResult = await probe.invokeRecordedHandlerAsFrame(
        'plugin:safe-mode-active',
        win.webContents.id,
        mainUrl,
        [],
      );
      const mainFrameAppVersionResult = await probe.invokeRecordedHandlerAsFrame(
        'app:get-version',
        win.webContents.id,
        mainUrl,
        [],
      );

      const subframeResults: Record<string, { ok: boolean; error?: string; value?: unknown }> = {};
      for (const [channel, args] of guardedChannels) {
        subframeResults[channel] = await probe.invokeRecordedHandlerAsFrame(
          channel,
          win.webContents.id,
          subframeUrl,
          args,
        );
      }

      return { mainFrameResult, mainFrameAppVersionResult, subframeResults };
    }, PROBE_GLOBAL);

    expect(subframeGuardProof.mainFrameResult).toEqual({ ok: true, value: false });
    expect(subframeGuardProof.mainFrameAppVersionResult).toEqual({ ok: true, value: expect.any(String) });
    for (const channel of [
      'plugin:safe-mode-active',
      'marketplace:get-settings',
      'file:read',
      'pty:get-buffer',
      'process:exec',
      'agent:get-orchestrators',
      'app:get-version',
      'project:list',
      'git:info',
      'window:list-popouts',
      'annex:get-status',
      'annex-client:get-satellites',
      'chat:get-runtime-settings',
      'actions:list',
      'dispatcher:get',
      'group-project:list',
      'mcp-binding:get-bindings',
      'managed:list-templates',
      'scribe:get-overview',
      'settings:clipboard:get',
      'html-preview:permissions',
      'feedback:get-status',
      'telemetry-settings:get-status',
      'goobers:get-state',
    ]) {
      expect(subframeGuardProof.subframeResults[channel]).toEqual({
        ok: false,
        error: 'IPC request refused: local Clubhouse host window required',
      });
    }
  } finally {
    await electronApp.close();
    profile.dispose();
  }
});

test('runs e2e-multifile in isolated OOPIF runtime with relative + dynamic imports, React import map, and distinct PID (#4939 step 4)', async () => {
  const testInfo = test.info();
  const fixtureSrc = path.resolve(__dirname, 'fixtures/community-plugins/e2e-multifile');
  const pluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-e2e-isolated-plugins-'));
  const pluginDest = path.join(pluginsDir, 'e2e-multifile');
  fs.cpSync(fixtureSrc, pluginDest, { recursive: true });

  // Run the temp copy as an app-scoped community plugin so initializePluginSystem()
  // automatically discovers and activates it through the isolated runtime host on startup.
  const manifestPath = path.join(pluginDest, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>;
  manifest.scope = 'app';
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');

  const profile = createDisposableProfile({ label: 'isolated-runtime' });
  const systemKvDir = path.join(profile.userDataDir, '.clubhouse', 'plugin-data', '_system', 'kv');
  fs.mkdirSync(systemKvDir, { recursive: true });
  fs.writeFileSync(path.join(systemKvDir, 'external-plugins-enabled.json'), 'true', 'utf-8');
  fs.writeFileSync(path.join(systemKvDir, 'app-enabled.json'), JSON.stringify(['e2e-multifile']), 'utf-8');

  let electronApp: Awaited<ReturnType<typeof launchApp>>['electronApp'] | undefined;
  try {
    const launched = await launchApp({
      profile,
      pluginsDir,
      env: { CLUBHOUSE_TEST_PLUGIN_ISOLATED_RUNTIME: '1' },
    });
    electronApp = launched.electronApp;
    const { window } = launched;

    expect(window.url().startsWith('file://')).toBe(true);

    // Wait for the isolated runtime iframe for e2e-multifile to appear and finish activate().
    await expect(async () => {
      const proof = await electronApp!.evaluate(async ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find(
          (candidate) => !candidate.webContents.getURL().startsWith('devtools://'),
        );
        if (!win) return null;
        const mainFrame = win.webContents.mainFrame;
        const runtimeFrame = mainFrame.framesInSubtree.find(
          (f) => f.url.startsWith('clubhouse-plugin-sandbox://') && f.url.endsWith('/runtime.html'),
        );
        if (!runtimeFrame) return null;
        const marker = await runtimeFrame.executeJavaScript(
          "document.documentElement.getAttribute('data-e2e-multifile')",
        );
        return {
          rendererPid: mainFrame.osProcessId,
          framePid: runtimeFrame.osProcessId,
          frameUrl: runtimeFrame.url,
          marker,
        };
      });
      expect(proof).not.toBeNull();
      expect(proof!.marker).toBe('sibling-resolved-ok:nested-ok:dynamic-import-ok');
    }).toPass({ timeout: 25_000 });

    // Host renderer DOM must NOT have the plugin's marker (plugin ran strictly inside the OOPIF).
    const hostMarker = await window.evaluate(() =>
      document.documentElement.getAttribute('data-e2e-multifile'),
    );
    expect(hostMarker).toBeNull();

    // Verify distinct OS PID, absent preload bridge, and in-frame React import-map resolution.
    const isolatedProof = await electronApp.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find(
        (candidate) => !candidate.webContents.getURL().startsWith('devtools://'),
      );
      if (!win) throw new Error('Main renderer window not found');

      const mainFrame = win.webContents.mainFrame;
      const runtimeFrame = mainFrame.framesInSubtree.find(
        (f) => f.url.startsWith('clubhouse-plugin-sandbox://') && f.url.endsWith('/runtime.html'),
      );
      if (!runtimeFrame) throw new Error('Isolated plugin runtime frame not found');

      const frameCheck = await runtimeFrame.executeJavaScript(`(async () => {
        const reactMod = await import('react');
        const reactDomMod = await import('react-dom');
        const jsxMod = await import('react/jsx-runtime');
        return {
          origin: window.location.origin,
          marker: document.documentElement.getAttribute('data-e2e-multifile'),
          clubhouseType: typeof window.clubhouse,
          requireType: typeof globalThis.require,
          processType: typeof globalThis.process,
          hasReactCreateElement: typeof reactMod.createElement === 'function',
          hasReactDomPortal: typeof reactDomMod.createPortal === 'function',
          hasJsxRuntime: typeof jsxMod.jsx === 'function',
          reactMatchesGlobal: reactMod.createElement === globalThis.React?.createElement,
        };
      })()`);

      return {
        platform: process.platform,
        rendererPid: mainFrame.osProcessId,
        framePid: runtimeFrame.osProcessId,
        frameOrigin: runtimeFrame.origin,
        frameCheck,
      };
    });

    await testInfo.attach('plugin-isolated-runtime-proof.json', {
      body: JSON.stringify(isolatedProof, null, 2),
      contentType: 'application/json',
    });

    expect(isolatedProof.rendererPid).toBeGreaterThan(0);
    expect(isolatedProof.framePid).toBeGreaterThan(0);
    expect(isolatedProof.framePid).not.toBe(isolatedProof.rendererPid);
    expect(isolatedProof.frameOrigin).toMatch(/^clubhouse-plugin-sandbox:\/\/p-[a-f0-9]+$/);
    expect(isolatedProof.frameCheck).toEqual({
      origin: isolatedProof.frameOrigin,
      marker: 'sibling-resolved-ok:nested-ok:dynamic-import-ok',
      clubhouseType: 'undefined',
      requireType: 'undefined',
      processType: 'undefined',
      hasReactCreateElement: true,
      hasReactDomPortal: true,
      hasJsxRuntime: true,
      reactMatchesGlobal: true,
    });
  } finally {
    await electronApp?.close();
    profile.dispose();
    fs.rmSync(pluginsDir, { recursive: true, force: true });
  }
});

test('isolated fixture writes, reads, and persists scoped storage, workspace data file, and settings across restart (#4939 step 5)', async () => {
  const testInfo = test.info();
  const pluginId = 'e2e-isolated-storage';
  const pluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-e2e-isolated-storage-'));
  const pluginDir = path.join(pluginsDir, pluginId);
  fs.mkdirSync(pluginDir, { recursive: true });

  fs.writeFileSync(
    path.join(pluginDir, 'manifest.json'),
    JSON.stringify({
      id: pluginId,
      name: 'E2E Isolated Storage Fixture',
      version: '1.0.0',
      description: 'Proves broker-scoped storage, workspace data files, and settings persist across restart.',
      author: 'Clubhouse E2E',
      engine: { api: 0.9 },
      scope: 'app',
      main: './main.js',
      permissions: ['storage', 'workspace'],
      contributes: { help: {} },
    }, null, 2),
    'utf-8',
  );

  fs.writeFileSync(
    path.join(pluginDir, 'main.js'),
    `export async function activate(_ctx, api) {
  const prevStorage = await api.storage.global.read('counter');
  const nextCount = typeof prevStorage === 'number' ? prevStorage + 1 : 1;
  await api.storage.global.write('counter', nextCount);
  const readBack = await api.storage.global.read('counter');
  const keys = await api.storage.global.list();

  const fileName = 'probe-data.txt';
  const prevFile = (await api.workspace.exists(fileName))
    ? await api.workspace.readFile(fileName)
    : null;
  const nextFile = 'isolated-step5-run-' + nextCount;
  await api.workspace.writeFile(fileName, nextFile);
  const fileReadBack = await api.workspace.readFile(fileName);

  let traversalBlocked = false;
  try {
    await api.workspace.readFile('../_system/kv/app-enabled.json');
  } catch {
    traversalBlocked = true;
  }

  const prevSetting = api.settings.get('probeSetting') ?? null;
  api.settings.set('probeSetting', 'persisted-' + nextCount);

  document.documentElement.setAttribute(
    'data-e2e-isolated-storage',
    JSON.stringify({
      prevStorage: prevStorage ?? null,
      readBack,
      keys,
      prevFile,
      fileReadBack,
      traversalBlocked,
      prevSetting,
      settingNow: api.settings.get('probeSetting'),
    }),
  );
}
`,
    'utf-8',
  );

  const profile = createDisposableProfile({ label: 'isolated-storage' });
  const systemKvDir = path.join(profile.userDataDir, '.clubhouse', 'plugin-data', '_system', 'kv');
  fs.mkdirSync(systemKvDir, { recursive: true });
  fs.writeFileSync(path.join(systemKvDir, 'external-plugins-enabled.json'), 'true', 'utf-8');
  fs.writeFileSync(path.join(systemKvDir, 'app-enabled.json'), JSON.stringify([pluginId]), 'utf-8');

  const readFixtureReport = async (appHandle: Awaited<ReturnType<typeof launchApp>>['electronApp']) => {
    let parsed: Record<string, unknown> | null = null;
    await expect(async () => {
      const raw = await appHandle.evaluate(async ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find(
          (candidate) => !candidate.webContents.getURL().startsWith('devtools://'),
        );
        if (!win) return null;
        const runtimeFrame = win.webContents.mainFrame.framesInSubtree.find(
          (f) => f.url.startsWith('clubhouse-plugin-sandbox://') && f.url.endsWith('/runtime.html'),
        );
        if (!runtimeFrame) return null;
        return runtimeFrame.executeJavaScript(
          "document.documentElement.getAttribute('data-e2e-isolated-storage')",
        );
      });
      expect(typeof raw).toBe('string');
      parsed = JSON.parse(raw as string) as Record<string, unknown>;
    }).toPass({ timeout: 25_000 });
    return parsed!;
  };

  let electronApp: Awaited<ReturnType<typeof launchApp>>['electronApp'] | undefined;
  try {
    // Launch 1: write storage key, workspace data file, and setting through the broker
    const launch1 = await launchApp({
      profile,
      pluginsDir,
      env: { CLUBHOUSE_TEST_PLUGIN_ISOLATED_RUNTIME: '1' },
    });
    electronApp = launch1.electronApp;

    const run1 = await readFixtureReport(electronApp);
    expect(run1).toEqual({
      prevStorage: null,
      readBack: 1,
      keys: ['counter'],
      prevFile: null,
      fileReadBack: 'isolated-step5-run-1',
      traversalBlocked: true,
      prevSetting: null,
      settingNow: 'persisted-1',
    });

    // Confirm on-disk layout matches existing paths and fire-and-forget settings.set landed before restart
    const kvFile = path.join(profile.userDataDir, '.clubhouse', 'plugin-data', pluginId, 'kv', 'counter.json');
    const dataFile = path.join(profile.userDataDir, '.clubhouse', 'plugin-data', pluginId, 'workspace', 'probe-data.txt');
    const settingsFile = path.join(systemKvDir, `settings-app-${pluginId}.json`);
    await expect(async () => {
      expect(JSON.parse(fs.readFileSync(kvFile, 'utf-8'))).toBe(1);
      expect(fs.readFileSync(dataFile, 'utf-8')).toBe('isolated-step5-run-1');
      expect(JSON.parse(fs.readFileSync(settingsFile, 'utf-8'))).toEqual({ probeSetting: 'persisted-1' });
    }).toPass({ timeout: 10_000 });

    await electronApp.close();
    electronApp = undefined;

    // Launch 2: restart against the same profile and verify persistence across restart
    const launch2 = await launchApp({
      profile,
      pluginsDir,
      env: { CLUBHOUSE_TEST_PLUGIN_ISOLATED_RUNTIME: '1' },
    });
    electronApp = launch2.electronApp;

    const run2 = await readFixtureReport(electronApp);
    await testInfo.attach('plugin-isolated-storage-proof.json', {
      body: JSON.stringify({ run1, run2 }, null, 2),
      contentType: 'application/json',
    });

    expect(run2).toEqual({
      prevStorage: 1,
      readBack: 2,
      keys: ['counter'],
      prevFile: 'isolated-step5-run-1',
      fileReadBack: 'isolated-step5-run-2',
      traversalBlocked: true,
      prevSetting: 'persisted-1',
      settingNow: 'persisted-2',
    });
  } finally {
    await electronApp?.close();
    profile.dispose();
    fs.rmSync(pluginsDir, { recursive: true, force: true });
  }
});

test('isolated fixture registers a command that runs from the command palette and shows a host notice (#4939 step 6)', async () => {
  const testInfo = test.info();
  const pluginId = 'e2e-isolated-commands';
  const commandTitle = 'Isolated Fixture Say Hello';
  const pluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-e2e-isolated-commands-'));
  const pluginDir = path.join(pluginsDir, pluginId);
  fs.mkdirSync(pluginDir, { recursive: true });

  fs.writeFileSync(
    path.join(pluginDir, 'manifest.json'),
    JSON.stringify({
      id: pluginId,
      name: 'E2E Isolated Commands',
      version: '1.0.0',
      description: 'Registers a command in its isolated frame and shows a notice when the palette runs it.',
      author: 'Clubhouse E2E',
      engine: { api: 0.9 },
      scope: 'app',
      main: './main.js',
      permissions: ['commands', 'notifications'],
      contributes: { help: {} },
    }, null, 2),
    'utf-8',
  );

  // The handler lives only inside the isolated frame; the host knows the command ID and title.
  fs.writeFileSync(
    path.join(pluginDir, 'main.js'),
    `let runs = 0;
export function activate(ctx, api) {
  ctx.subscriptions.push(api.commands.registerWithHotkey('say-hello', ${JSON.stringify(commandTitle)}, () => {
    runs += 1;
    document.documentElement.setAttribute('data-e2e-isolated-command-runs', String(runs));
    api.ui.showNotice('Hello from the isolated frame');
  }, ''));
  document.documentElement.setAttribute('data-e2e-isolated-command-runs', '0');
}
`,
    'utf-8',
  );

  const profile = createDisposableProfile({ label: 'isolated-commands' });
  const systemKvDir = path.join(profile.userDataDir, '.clubhouse', 'plugin-data', '_system', 'kv');
  fs.mkdirSync(systemKvDir, { recursive: true });
  fs.writeFileSync(path.join(systemKvDir, 'external-plugins-enabled.json'), 'true', 'utf-8');
  fs.writeFileSync(path.join(systemKvDir, 'app-enabled.json'), JSON.stringify([pluginId]), 'utf-8');

  const readRuns = async (appHandle: Awaited<ReturnType<typeof launchApp>>['electronApp']) =>
    appHandle.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find(
        (candidate) => !candidate.webContents.getURL().startsWith('devtools://'),
      );
      if (!win) return null;
      const runtimeFrame = win.webContents.mainFrame.framesInSubtree.find(
        (f) => f.url.startsWith('clubhouse-plugin-sandbox://') && f.url.endsWith('/runtime.html'),
      );
      if (!runtimeFrame) return null;
      return runtimeFrame.executeJavaScript(
        "document.documentElement.getAttribute('data-e2e-isolated-command-runs')",
      ) as Promise<string | null>;
    });

  let electronApp: Awaited<ReturnType<typeof launchApp>>['electronApp'] | undefined;
  try {
    const launched = await launchApp({
      profile,
      pluginsDir,
      env: { CLUBHOUSE_TEST_PLUGIN_ISOLATED_RUNTIME: '1' },
    });
    electronApp = launched.electronApp;
    const { window } = launched;

    // activate() ran in the isolated frame.
    await expect(async () => {
      expect(await readRuns(electronApp!)).toBe('0');
    }).toPass({ timeout: 25_000 });

    // Open the palette and find the isolated plugin's command by its title.
    const overlay = window.locator('[data-testid="command-palette-overlay"]');
    await expect(async () => {
      if (!(await overlay.isVisible().catch(() => false))) {
        await window.keyboard.press('Meta+k');
      }
      await expect(overlay).toBeVisible({ timeout: 2_000 });
      await overlay.locator('input').fill(commandTitle);
      await expect(
        overlay.locator('[role="option"][aria-selected="true"]'),
      ).toContainText(commandTitle, { timeout: 2_000 });
    }).toPass({ timeout: 20_000 });

    await window.keyboard.press('Enter');

    // The in-frame handler ran, and its notice rendered as a host toast.
    await expect(async () => {
      expect(await readRuns(electronApp!)).toBe('1');
    }).toPass({ timeout: 10_000 });
    const toast = window.locator('[data-testid="toast-message"]', {
      hasText: 'Plugin: E2E Isolated Commands (e2e-isolated-commands): Hello from the isolated frame',
    });
    await expect(toast).toBeVisible({ timeout: 10_000 });

    // The plugin's handler never ran in the host renderer.
    const hostRuns = await window.evaluate(() =>
      document.documentElement.getAttribute('data-e2e-isolated-command-runs'),
    );
    expect(hostRuns).toBeNull();

    await testInfo.attach('plugin-isolated-commands-proof.json', {
      body: JSON.stringify({ frameRuns: await readRuns(electronApp), toast: await toast.textContent() }, null, 2),
      contentType: 'application/json',
    });
  } finally {
    await electronApp?.close();
    profile.dispose();
    fs.rmSync(pluginsDir, { recursive: true, force: true });
  }
});
