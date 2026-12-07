/**
 * Shared URL format for the custom `clubhouse-plugin:` module protocol (Part B).
 *
 * This is the single source of truth for the URL shape so the renderer (which
 * BUILDS the URL in plugin-loader) and the main process (which PARSES it in the
 * protocol handler) can never drift. Pure — no Electron, no fs — so it unit-tests
 * trivially and can be imported from either layer.
 *
 * Shape: `clubhouse-plugin://plugin/v<version>/<absolute-file-path>`
 *
 * The cache-busting version lives in the PATH (not a query) on purpose: a custom
 * standard scheme resolves relative imports via normal URL resolution, so an
 * entry at `…/v<ts>/<dir>/main.js` resolves `import './util.js'` to
 * `…/v<ts>/<dir>/util.js` — the version prefix propagates to every sibling, so a
 * hot-reload (new <ts>) busts the whole module subtree. A query param would NOT
 * propagate to sibling URLs, leaving them ESM-cached. This also sidesteps the
 * `?v=`-on-`file://` failure (#1499 Bug 2) entirely.
 */

export const PLUGIN_PROTOCOL_SCHEME = 'clubhouse-plugin';

/**
 * Custom standard/secure scheme reserved for isolated community plugin frames (#4939).
 * Each plugin receives a distinct opaque host (`clubhouse-plugin-sandbox://<opaque-id>/`)
 * so Chromium Site Isolation places it in an out-of-process frame (OOPIF).
 * Currently dormant outside the unpackaged E2E isolation probe.
 */
export const PLUGIN_SANDBOX_PROTOCOL_SCHEME = 'clubhouse-plugin-sandbox';

/** Test-only launch arg enabling the one-shot MessagePort relay in preload for the isolation probe. */
export const PLUGIN_ISOLATION_PROBE_ARG = '--clubhouse-test-plugin-isolation-probe';

/** Test-only IPC / postMessage channel for the isolation probe's MessagePort relay. */
export const PLUGIN_ISOLATION_PROBE_PORT_CHANNEL = 'clubhouse-test:plugin-isolation-probe-port';

/** Dev/E2E-only launch arg enabling the isolated plugin runtime host (#4939 step 4; dormant in production). */
export const PLUGIN_ISOLATED_RUNTIME_ARG = '--clubhouse-test-plugin-isolated-runtime';

/** Host-only IPC / postMessage channel for relaying a PluginBroker MessagePort once to the host renderer. */
export const PLUGIN_ISOLATED_PORT_CHANNEL = 'clubhouse-plugin-isolated:port';

/** Document paths served inside each plugin's opaque sandbox origin. */
export const PLUGIN_SANDBOX_RUNTIME_PATH = '/runtime.html';
export const PLUGIN_SANDBOX_SURFACE_PATH = '/surface.html';

/** Internal reserved prefix on each plugin's sandbox origin for Clubhouse-supplied bootstrap & shims. */
export const PLUGIN_SANDBOX_INTERNAL_PREFIX = '/__clubhouse_runtime/';
export const PLUGIN_SANDBOX_BOOTSTRAP_PATH = '/__clubhouse_runtime/bootstrap.js';
export const PLUGIN_SANDBOX_SHIM_PATHS = {
  react: '/__clubhouse_runtime/shims/react.js',
  'react-dom': '/__clubhouse_runtime/shims/react-dom.js',
  'react-dom/client': '/__clubhouse_runtime/shims/react-dom-client.js',
  'react/jsx-runtime': '/__clubhouse_runtime/shims/react-jsx-runtime.js',
} as const;

const OPAQUE_HOST_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isValidPluginSandboxHost(host: string): boolean {
  return OPAQUE_HOST_REGEX.test(host);
}

/** Build the origin (`clubhouse-plugin-sandbox://<opaque-host>`) for an isolated plugin. */
export function buildPluginSandboxOrigin(opaqueHost: string): string {
  if (!isValidPluginSandboxHost(opaqueHost)) {
    throw new Error(`Invalid plugin sandbox host: ${opaqueHost}`);
  }
  return `${PLUGIN_SANDBOX_PROTOCOL_SCHEME}://${opaqueHost}`;
}

/** Build the runtime document URL (`clubhouse-plugin-sandbox://<opaque-host>/runtime.html`). */
export function buildPluginSandboxRuntimeUrl(opaqueHost: string): string {
  return `${buildPluginSandboxOrigin(opaqueHost)}${PLUGIN_SANDBOX_RUNTIME_PATH}`;
}

/**
 * Build a `clubhouse-plugin-sandbox://<opaque-host>/v<version>/<relative-path>` URL
 * for a module file inside an isolated plugin's root directory.
 *
 * The version prefix in the path propagates across relative ESM imports
 * (`import './sibling.js'`) so hot-reload busts the entire module subtree,
 * and omits OS drive letters / absolute paths so URLs are uniform on macOS,
 * Linux, and Windows.
 */
export function buildPluginSandboxModuleUrl(
  opaqueHost: string,
  relativePath: string,
  version: number | string,
): string {
  const origin = buildPluginSandboxOrigin(opaqueHost);
  const normalized = relativePath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^\.\//, '');
  if (!normalized || normalized.includes('\0')) {
    throw new Error(`Invalid plugin sandbox relative path: ${relativePath}`);
  }
  const encodedPath = normalized
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${origin}/v${version}/${encodedPath}`;
}

/**
 * Parse a `clubhouse-plugin-sandbox://` module URL into `{ opaqueHost, version, relativePath }`.
 * Returns `null` for malformed URLs, internal runtime paths, or path traversal attempts.
 * PURE — main still runs `realPathWithinRoot` against the plugin root on disk.
 */
export function parsePluginSandboxModuleUrl(
  url: string,
): { opaqueHost: string; version: string; relativePath: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${PLUGIN_SANDBOX_PROTOCOL_SCHEME}:`) return null;
  if (!isValidPluginSandboxHost(parsed.hostname)) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  const match = decoded.match(/^\/v([^/]+)\/(.+)$/);
  if (!match) return null;

  const version = match[1];
  const relativePath = match[2];
  if (!relativePath || relativePath.includes('\0') || relativePath.includes('\\')) return null;

  const segments = relativePath.split('/');
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')) return null;

  return { opaqueHost: parsed.hostname, version, relativePath };
}

/**
 * True when `urlOrOrigin` belongs to the `clubhouse-plugin-sandbox:` scheme
 * (including `blob:clubhouse-plugin-sandbox://...`).
 */
export function isPluginSandboxUrl(urlOrOrigin: string | undefined | null): boolean {
  if (typeof urlOrOrigin !== 'string' || urlOrOrigin.length === 0) return false;
  return (
    urlOrOrigin.startsWith(`${PLUGIN_SANDBOX_PROTOCOL_SCHEME}://`) ||
    urlOrOrigin.startsWith(`blob:${PLUGIN_SANDBOX_PROTOCOL_SCHEME}://`)
  );
}

/** Fixed authority. The real plugin path lives in the URL path, not the host. */
export const PLUGIN_PROTOCOL_HOST = 'plugin';

/**
 * Build a `clubhouse-plugin://` URL for an absolute plugin module path.
 * `version` is typically `Date.now()` captured at (re)load time for cache-busting.
 */
export function buildPluginModuleUrl(absFilePath: string, version: number | string): string {
  // Normalize Windows backslashes to forward slashes for URL pathing.
  const normalized = absFilePath.replace(/\\/g, '/');
  // Guarantee a single leading slash (macOS/Linux already have it; Windows
  // "C:/…" does not), then percent-encode each segment but keep '/' separators.
  const withSlash = normalized.startsWith('/') ? normalized : `/${normalized}`;
  // Percent-encode each segment, but keep ':' literal so a Windows drive letter
  // ("C:") stays readable — ':' is valid in a non-leading URL path segment.
  const encodedPath = withSlash
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/%3A/gi, ':'))
    .join('/');
  return `${PLUGIN_PROTOCOL_SCHEME}://${PLUGIN_PROTOCOL_HOST}/v${version}${encodedPath}`;
}

/**
 * Parse a `clubhouse-plugin://` URL back into its version + absolute file path.
 * Returns null for anything that isn't a well-formed URL for this scheme/host.
 * PURE — does no filesystem access or security validation; the caller (main
 * process) must `realpath` + validate the path is within the plugins root.
 */
export function parsePluginModuleUrl(url: string): { version: string; filePath: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${PLUGIN_PROTOCOL_SCHEME}:`) return null;
  if (parsed.hostname !== PLUGIN_PROTOCOL_HOST) return null;

  // pathname is `/v<version>/<abs path…>` (percent-encoded). Decode, then split
  // the version prefix from the absolute path.
  const decoded = decodeURIComponent(parsed.pathname);
  const match = decoded.match(/^\/v([^/]+)(\/.+)$/);
  if (!match) return null;

  const version = match[1];
  let filePath = match[2]; // begins with '/'

  // Windows: "/C:/Users/…" → "C:/Users/…"
  if (/^\/[A-Za-z]:\//.test(filePath)) {
    filePath = filePath.slice(1);
  }

  return { version, filePath };
}
