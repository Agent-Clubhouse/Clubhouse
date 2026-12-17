/**
 * Main-process resolution + security validation for the `clubhouse-plugin:`
 * module protocol (Part B). The URL format itself lives in the shared,
 * renderer-safe `plugin-protocol-url` module; this file adds the parts that are
 * main-only: filesystem resolution and the symlink-safe within-root check.
 *
 * Pure-ish: imports only `path` (no Electron, no direct `fs`). The `realpath`
 * function is injected so the traversal/symlink-escape logic is fully
 * unit-testable; the Electron wiring in `index.ts` passes `fs.promises.realpath`.
 */
import * as path from 'path';
import {
  parsePluginModuleUrl,
  parsePluginSandboxModuleUrl,
} from '../shared/plugin-protocol-url';

/**
 * HTTP response headers for serving a plugin module over the `clubhouse-plugin:`
 * scheme.
 *
 * `Access-Control-Allow-Origin` is mandatory and must NOT be gated on
 * packaged-vs-dev: a dynamic ESM `import()` of this scheme is ALWAYS
 * cross-origin, because the renderer's origin is `file://` (prod) or
 * `http://localhost` (dev) — never `clubhouse-plugin://`. Module fetches use
 * CORS mode, so a response without this header is rejected by the browser with
 * "Failed to fetch dynamically imported module", which breaks plugin loading in
 * every build. (An earlier `!app.isPackaged` gate wrongly assumed prod was
 * same-origin.) The served file is already validated within the plugins root by
 * `resolvePluginModulePath`, so allowing any origin to read it is safe.
 */
export function pluginModuleResponseHeaders(): Record<string, string> {
  return {
    'content-type': 'text/javascript; charset=utf-8',
    'access-control-allow-origin': '*',
  };
}

/**
 * Strict Content-Security-Policy response header for isolated plugin sandbox
 * documents (`clubhouse-plugin-sandbox://<opaque-id>/`, #4939).
 *
 * Enforced via HTTP response header (not `<meta>`): no inline scripts, no eval,
 * no outbound network connections (`connect-src 'none'`), no nested frames, and
 * no object/base/form escapes.
 */
export const PLUGIN_SANDBOX_CSP =
  "default-src 'self'; script-src 'self'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

export function pluginSandboxDocumentResponseHeaders(): Record<string, string> {
  return {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': PLUGIN_SANDBOX_CSP,
  };
}

/**
 * Response headers for the isolated plugin runtime bootstrap document
 * (`/runtime.html`). Uses a static `'sha256-...'` hash of the exact static
 * import-map JSON so `<script type="importmap">` parses under CSP without
 * enabling `'unsafe-inline'`, `'unsafe-eval'`, or any readable per-document
 * `'nonce-...'` token.
 */
export function pluginSandboxRuntimeDocumentResponseHeaders(importMapSha256: string): Record<string, string> {
  return {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy':
      `default-src 'self'; script-src 'self' 'sha256-${importMapSha256}'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`,
  };
}

export function pluginSandboxScriptResponseHeaders(): Record<string, string> {
  return {
    'content-type': 'text/javascript; charset=utf-8',
    'content-security-policy': PLUGIN_SANDBOX_CSP,
  };
}

export function pluginSandboxAssetResponseHeaders(filePath: string): Record<string, string> {
  const ext = path.extname(filePath).toLowerCase();
  let contentType = 'text/javascript; charset=utf-8';
  if (ext === '.css') contentType = 'text/css; charset=utf-8';
  else if (ext === '.json') contentType = 'application/json; charset=utf-8';
  return {
    'content-type': contentType,
    'content-security-policy': PLUGIN_SANDBOX_CSP,
  };
}

/**
 * True iff `target` is the root itself or strictly underneath it. Compares
 * against `root + sep` so `/a/plugins-evil` does NOT match root `/a/plugins`.
 */
export function isPathWithinRoot(target: string, root: string): boolean {
  const normRoot = path.resolve(root);
  const normTarget = path.resolve(target);
  return normTarget === normRoot || normTarget.startsWith(normRoot + path.sep);
}

/**
 * The real path of `filePath` if it lies within `root`, otherwise null. Both
 * sides are canonicalized: links are followed before the comparison, and a root
 * that is itself behind a link still contains its own files. A root that can't
 * be resolved (e.g. it doesn't exist) is compared as written. Throws when the
 * file can't be resolved. `realpathFn` is injected for testability.
 */
export async function realPathWithinRoot(
  filePath: string,
  root: string,
  realpathFn: (p: string) => Promise<string>,
): Promise<string | null> {
  let realRoot: string;
  try {
    realRoot = await realpathFn(path.resolve(root));
  } catch {
    realRoot = path.resolve(root);
  }
  const realPath = await realpathFn(path.resolve(filePath));
  return isPathWithinRoot(realPath, realRoot) ? realPath : null;
}

/**
 * Resolve a `clubhouse-plugin://` request URL to a real, validated file path.
 *
 * Order matters:
 *   1. parse the URL → absolute candidate path
 *   2. `realpath` it — FOLLOWS symlinks (and throws if the file is missing)
 *   3. THEN check the realpath is within the plugins root
 * Doing realpath before the check is what prevents a symlink inside the plugins
 * dir from pointing outside it and escaping the sandbox. PLUGIN.LOAD_MODULE_SOURCE
 * applies the same check (`realPathWithinRoot`).
 *
 * Throws on malformed URL, missing file, or out-of-root path. `realpathFn` is
 * injected for testability.
 */
export async function resolvePluginModulePath(
  url: string,
  pluginsRoot: string,
  realpathFn: (p: string) => Promise<string>,
): Promise<string> {
  const parsed = parsePluginModuleUrl(url);
  if (!parsed) {
    throw new Error(`Invalid plugin module URL: ${url}`);
  }
  const realPath = await realPathWithinRoot(parsed.filePath, pluginsRoot, realpathFn);
  if (realPath === null) {
    throw new Error(`Access denied: "${parsed.filePath}" is outside the plugins root`);
  }
  return realPath;
}

/**
 * Thrown when a `clubhouse-plugin-sandbox:` module path resolves outside its
 * allowed plugin root or community plugins root.
 */
export class PluginSandboxAccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PluginSandboxAccessDeniedError';
  }
}

/**
 * Resolve a `clubhouse-plugin-sandbox://<opaque-host>/v<version>/<relative-path>`
 * URL to a real, validated file path confined to BOTH this plugin's directory
 * (`pluginRoot`) AND the overall community plugins directory (`pluginsRoot`).
 *
 * Reuses `realPathWithinRoot` so symlinks inside a plugin directory cannot
 * escape into another plugin or elsewhere on disk.
 */
export async function resolvePluginSandboxModulePath(
  url: string,
  pluginRoot: string,
  pluginsRoot: string,
  realpathFn: (p: string) => Promise<string>,
): Promise<string> {
  const parsed = parsePluginSandboxModuleUrl(url);
  if (!parsed) {
    throw new Error(`Invalid plugin sandbox module URL: ${url}`);
  }
  const candidate = path.resolve(pluginRoot, parsed.relativePath);
  const withinPlugin = await realPathWithinRoot(candidate, pluginRoot, realpathFn);
  if (withinPlugin === null) {
    throw new PluginSandboxAccessDeniedError(`Access denied: "${parsed.relativePath}" is outside the plugin root`);
  }
  const withinPluginsRoot = await realPathWithinRoot(withinPlugin, pluginsRoot, realpathFn);
  if (withinPluginsRoot === null) {
    throw new PluginSandboxAccessDeniedError(`Access denied: "${parsed.relativePath}" is outside the plugins root`);
  }
  return withinPluginsRoot;
}
