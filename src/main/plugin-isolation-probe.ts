/**
 * Dormant test-only E2E probe seam for the plugin isolation container spike (#4939).
 *
 * Completely inactive in packaged builds and whenever
 * `CLUBHOUSE_TEST_PLUGIN_ISOLATION_PROBE !== '1'`. When enabled by
 * `e2e/plugin-isolation-probe.spec.ts`, registers an in-memory protocol handler
 * for `clubhouse-plugin-sandbox://` serving only the probe's static runtime and
 * surface documents, and installs a main-side helper to mint one-shot
 * `MessageChannelMain` echo ports.
 *
 * Makes no product behavior changes and does not load any real plugin files.
 */
import { app, ipcMain, MessageChannelMain, session, webContents } from 'electron';
import {
  PLUGIN_ISOLATION_PROBE_PORT_CHANNEL,
  PLUGIN_SANDBOX_PROTOCOL_SCHEME,
} from '../shared/plugin-protocol-url';
import {
  pluginSandboxDocumentResponseHeaders,
  pluginSandboxScriptResponseHeaders,
} from './plugin-protocol';

export const PLUGIN_ISOLATION_PROBE_ENV = 'CLUBHOUSE_TEST_PLUGIN_ISOLATION_PROBE';
export const PLUGIN_ISOLATION_PROBE_GLOBAL = '__clubhouseTestPluginIsolationProbe';

const ALLOWED_PROBE_HOSTS = ['probe-plugin-a', 'probe-plugin-b'] as const;
const ALLOWED_PROBE_DOCUMENT_PATHS = ['/runtime.html', '/surface.html'] as const;
const ALLOWED_PROBE_FRAME_URLS = new Set<string>(
  ALLOWED_PROBE_HOSTS.flatMap((host) =>
    ALLOWED_PROBE_DOCUMENT_PATHS.map((pathname) => `${PLUGIN_SANDBOX_PROTOCOL_SCHEME}://${host}${pathname}`),
  ),
);

export function isPluginIsolationProbeEnabled(): boolean {
  return Boolean(app && !app.isPackaged && process.env[PLUGIN_ISOLATION_PROBE_ENV] === '1');
}

/**
 * True iff the probe is active and `url` matches one of the probe's exact
 * fixed subframe document URLs. All other subframe navigations remain blocked
 * by `window-security-guards.ts`.
 */
export function isAllowedProbeFrameUrl(url: string): boolean {
  if (!isPluginIsolationProbeEnabled()) return false;
  return ALLOWED_PROBE_FRAME_URLS.has(url);
}

const RUNTIME_HTML = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>probe-runtime</title></head>
<body>
<div id="runtime-root">runtime</div>
<script src="/runtime.js"></script>
</body>
</html>`;

const RUNTIME_JS = `(() => {
  const cspViolations = [];
  window.addEventListener('securitypolicyviolation', (event) => {
    cspViolations.push({
      violatedDirective: event.violatedDirective,
      effectiveDirective: event.effectiveDirective,
      blockedURI: event.blockedURI,
    });
  });

  let parentDocBlocked = false;
  try {
    void window.parent.document.title;
  } catch {
    parentDocBlocked = true;
  }

  const env = {
    origin: window.location.origin,
    host: window.location.hostname,
    clubhouseType: typeof window.clubhouse,
    requireType: typeof globalThis.require,
    processType: typeof globalThis.process,
    parentDocBlocked,
  };

  let brokerPort = null;
  let portRelayCount = 0;

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    if (!event.data || event.data.type !== 'clubhouse-probe-port') return;
    const port = event.ports && event.ports[0];
    if (!port) return;
    portRelayCount += 1;
    // One-shot latch: ignore any subsequent port handoffs after the first.
    if (brokerPort) {
      port.close();
      return;
    }
    brokerPort = port;
    brokerPort.start();
    window.parent.postMessage({ type: 'clubhouse-probe-port-ready', host: window.location.hostname }, '*');
  });

  // Shared module-level state owned by the runtime frame; mutated by events
  // dispatched inside the same-origin sibling surface frame.
  let moduleClickCount = 0;

  window.__probeRuntime = {
    getEnv() {
      return { ...env, hasPort: Boolean(brokerPort), portRelayCount };
    },
    async runCspChecks() {
      let evalBlocked = false;
      try {
        // Intentional CSP verification inside the isolated probe frame.
        eval('1 + 1');
      } catch {
        evalBlocked = true;
      }

      window.__inlineScriptRan = false;
      const inline = document.createElement('script');
      inline.textContent = 'window.__inlineScriptRan = true;';
      document.head.appendChild(inline);

      let connectBlocked = false;
      try {
        await fetch('https://example.invalid/probe');
      } catch {
        connectBlocked = true;
      }

      // Allow queued securitypolicyviolation events one microtask/macrotask turn.
      await new Promise((resolve) => setTimeout(resolve, 0));

      return {
        evalBlocked,
        inlineScriptRan: Boolean(window.__inlineScriptRan),
        connectBlocked,
        cspViolations: [...cspViolations],
      };
    },
    echoViaPort(payload) {
      if (!brokerPort) {
        return Promise.reject(new Error('No broker port received'));
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Port echo timed out')), 5000);
        const onMessage = (event) => {
          clearTimeout(timer);
          brokerPort.removeEventListener('message', onMessage);
          resolve(event.data);
        };
        brokerPort.addEventListener('message', onMessage);
        brokerPort.postMessage(payload);
      });
    },
    mountIntoSiblingSurface() {
      let surfaceWin = null;
      let crossOriginSiblingBlocked = false;
      const count = window.parent.length;
      for (let i = 0; i < count; i += 1) {
        const sibling = window.parent[i];
        if (sibling === window) continue;
        try {
          if (sibling.location.origin === window.location.origin && sibling.__probeRole === 'surface') {
            surfaceWin = sibling;
          }
        } catch {
          crossOriginSiblingBlocked = true;
        }
      }
      if (!surfaceWin) {
        return { mounted: false, sameOrigin: false, crossOriginSiblingBlocked };
      }

      const surfaceDoc = surfaceWin.document;
      const root = surfaceDoc.getElementById('surface-root');
      if (!root) {
        return { mounted: false, sameOrigin: true, crossOriginSiblingBlocked };
      }

      // Mirror React 19's cross-frame root rendering contract: create elements
      // via root.ownerDocument and attach delegated event listeners on root.
      const render = () => {
        root.textContent = '';
        root.dataset.count = String(moduleClickCount);
        const btn = root.ownerDocument.createElement('button');
        btn.id = 'probe-btn';
        btn.type = 'button';
        btn.textContent = 'clicks:' + moduleClickCount;
        root.appendChild(btn);
      };

      root.addEventListener('click', (event) => {
        if (event.target && event.target.id === 'probe-btn') {
          moduleClickCount += 1;
          render();
        }
      });

      render();
      return {
        mounted: true,
        sameOrigin: surfaceWin.location.origin === window.location.origin,
        ownerDocDiffersFromRuntimeDoc: root.ownerDocument !== document,
        crossOriginSiblingBlocked,
        initialCount: moduleClickCount,
      };
    },
    getModuleClickCount() {
      return moduleClickCount;
    },
  };

  window.parent.postMessage({ type: 'clubhouse-probe-runtime-ready', env }, '*');
})();`;

const SURFACE_HTML = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>probe-surface</title></head>
<body>
<div id="surface-root"></div>
<script src="/surface.js"></script>
</body>
</html>`;

const SURFACE_JS = `(() => {
  window.__probeRole = 'surface';
  window.parent.postMessage({
    type: 'clubhouse-probe-surface-ready',
    host: window.location.hostname,
    clubhouseType: typeof window.clubhouse,
    requireType: typeof globalThis.require,
  }, '*');
})();`;

const PROBE_RESOURCE_SPECS: ReadonlyArray<readonly [string, () => Response]> = [
  ['/runtime.html', () => new Response(RUNTIME_HTML, { headers: pluginSandboxDocumentResponseHeaders() })],
  ['/runtime.js', () => new Response(RUNTIME_JS, { headers: pluginSandboxScriptResponseHeaders() })],
  ['/surface.html', () => new Response(SURFACE_HTML, { headers: pluginSandboxDocumentResponseHeaders() })],
  ['/surface.js', () => new Response(SURFACE_JS, { headers: pluginSandboxScriptResponseHeaders() })],
];

const ALLOWED_PROBE_RESOURCE_HANDLERS = new Map<string, () => Response>(
  ALLOWED_PROBE_HOSTS.flatMap((host) =>
    PROBE_RESOURCE_SPECS.map(([pathname, buildResponse]) => [
      `${PLUGIN_SANDBOX_PROTOCOL_SCHEME}://${host}${pathname}`,
      buildResponse,
    ] as const),
  ),
);

export function handleProbeSandboxRequest(url: string): Response {
  const buildResponse = ALLOWED_PROBE_RESOURCE_HANDLERS.get(url);
  if (!buildResponse) {
    return new Response('Not found', { status: 404 });
  }
  return buildResponse();
}

type RecordedInvokeHandler = (
  event: Electron.IpcMainInvokeEvent,
  ...args: unknown[]
) => unknown;

const probeRecordedHandlers = new Map<string, RecordedInvokeHandler>();

/**
 * Temporarily tap `ipcMain.handle` around `registerAllHandlers()` when the
 * probe is active so the E2E spec can dispatch realistic subframe events
 * directly against the real registered main-process handlers.
 *
 * Completely dormant (returns a no-op without touching `ipcMain`) unless
 * unpackaged and `CLUBHOUSE_TEST_PLUGIN_ISOLATION_PROBE=1`.
 */
export function beginPluginIsolationProbeIpcTap(): () => void {
  if (!isPluginIsolationProbeEnabled()) {
    return () => {};
  }
  probeRecordedHandlers.clear();
  const origHandle = ipcMain.handle.bind(ipcMain);
  const descriptor = Object.getOwnPropertyDescriptor(ipcMain, 'handle');
  ipcMain.handle = ((channel: string, listener: RecordedInvokeHandler) => {
    probeRecordedHandlers.set(channel, listener);
    return origHandle(channel, listener);
  }) as typeof ipcMain.handle;

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    if (descriptor) {
      Object.defineProperty(ipcMain, 'handle', descriptor);
    } else {
      delete (ipcMain as unknown as Record<string, unknown>).handle;
    }
  };
}

export function installPluginIsolationProbe(): void {
  if (!isPluginIsolationProbeEnabled()) return;

  session.defaultSession.protocol.handle(PLUGIN_SANDBOX_PROTOCOL_SCHEME, (request) =>
    handleProbeSandboxRequest(request.url),
  );

  const openPorts = new Set<Electron.MessagePortMain>();

  (globalThis as Record<string, unknown>)[PLUGIN_ISOLATION_PROBE_GLOBAL] = {
    mintEchoPort(webContentsId: number, boundPluginId: string): boolean {
      const target = webContents.fromId(webContentsId);
      if (!target || target.isDestroyed()) return false;
      const { port1, port2 } = new MessageChannelMain();
      openPorts.add(port1);
      port1.on('message', (event) => {
        port1.postMessage({
          echo: event.data,
          boundPluginId,
        });
      });
      port1.on('close', () => {
        openPorts.delete(port1);
      });
      port1.start();
      target.once('destroyed', () => {
        port1.close();
        openPorts.delete(port1);
      });
      target.postMessage(PLUGIN_ISOLATION_PROBE_PORT_CHANNEL, { boundPluginId }, [port2]);
      return true;
    },
    async invokeRecordedHandlerAsFrame(
      channel: string,
      webContentsId: number,
      frameUrl: string,
      args: unknown[] = [],
    ): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
      const handler = probeRecordedHandlers.get(channel);
      if (!handler) {
        return { ok: false, error: `No recorded IPC handler for ${channel}` };
      }
      const target = webContents.fromId(webContentsId);
      if (!target || target.isDestroyed()) {
        return { ok: false, error: 'Target webContents unavailable' };
      }
      const mainFrame = target.mainFrame;
      const targetFrame = mainFrame.url === frameUrl
        ? mainFrame
        : mainFrame.framesInSubtree.find((frame) => frame.url === frameUrl);
      if (!targetFrame) {
        return { ok: false, error: `Target frame not found: ${frameUrl}` };
      }
      const event = {
        sender: target,
        senderFrame: targetFrame,
        processId: targetFrame.processId,
        frameId: targetFrame.routingId,
      } as unknown as Electron.IpcMainInvokeEvent;
      try {
        const value = await handler(event, ...args);
        return { ok: true, value };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    closeAllPorts(): void {
      for (const port of openPorts) {
        port.close();
      }
      openPorts.clear();
    },
  };
}
