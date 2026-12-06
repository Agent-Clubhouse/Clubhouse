/**
 * Throwaway E2E container spike probe (#4939, child issue 1).
 *
 * Proves the per-plugin-origin out-of-process iframe (OOPIF) container on real
 * Electron across Linux, macOS and Windows in CI:
 *   1. Distinct OS PID from the app renderer (and between distinct plugin origins)
 *   2. `window.clubhouse`, `require` and `process` are undefined (no preload in subframes)
 *   3. One-shot MessagePort relay (main -> preload -> host -> runtime iframe) echo round-trip
 *   4. Runtime frame renders into a same-origin sibling surface frame (sharing module state)
 *   5. Strict CSP response header is enforced (blocks eval, inline script, outbound fetch)
 *
 * Runs behind `CLUBHOUSE_TEST_PLUGIN_ISOLATION_PROBE=1` (dormant in production
 * and all other specs). CI only; never run locally.
 */
import { test, expect } from '@playwright/test';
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
  } finally {
    await electronApp.close();
    profile.dispose();
  }
});
