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
import { app, MessageChannelMain, session, webContents } from 'electron';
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

const ALLOWED_PROBE_HOSTS = new Set(['probe-plugin-a', 'probe-plugin-b']);
const ALLOWED_PROBE_DOCUMENT_PATHS = new Set(['/runtime.html', '/surface.html']);

export function isPluginIsolationProbeEnabled(): boolean {
  return Boolean(app && !app.isPackaged && process.env[PLUGIN_ISOLATION_PROBE_ENV] === '1');
}

/**
 * True iff the probe is active and `url` is one of the probe's two fixed
 * subframe documents on a fixed probe origin. All other subframe navigations
 * remain blocked by `window-security-guards.ts`.
 */
export function isAllowedProbeFrameUrl(url: string): boolean {
  if (!isPluginIsolationProbeEnabled()) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === `${PLUGIN_SANDBOX_PROTOCOL_SCHEME}:` &&
    ALLOWED_PROBE_HOSTS.has(parsed.hostname) &&
    ALLOWED_PROBE_DOCUMENT_PATHS.has(parsed.pathname) &&
    parsed.search === '' &&
    parsed.hash === ''
  );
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

export function handleProbeSandboxRequest(url: string): Response {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return new Response('Not found', { status: 404 });
  }
  if (parsed.protocol !== `${PLUGIN_SANDBOX_PROTOCOL_SCHEME}:` || !ALLOWED_PROBE_HOSTS.has(parsed.hostname)) {
    return new Response('Not found', { status: 404 });
  }
  switch (parsed.pathname) {
    case '/runtime.html':
      return new Response(RUNTIME_HTML, { headers: pluginSandboxDocumentResponseHeaders() });
    case '/runtime.js':
      return new Response(RUNTIME_JS, { headers: pluginSandboxScriptResponseHeaders() });
    case '/surface.html':
      return new Response(SURFACE_HTML, { headers: pluginSandboxDocumentResponseHeaders() });
    case '/surface.js':
      return new Response(SURFACE_JS, { headers: pluginSandboxScriptResponseHeaders() });
    default:
      return new Response('Not found', { status: 404 });
  }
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
    closeAllPorts(): void {
      for (const port of openPorts) {
        port.close();
      }
      openPorts.clear();
    },
  };
}
