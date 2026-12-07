/**
 * Main-process host for isolated community plugin runtimes (#4939 step 4).
 *
 * DORMANT BY DEFAULT IN PRODUCTION (`PLUGIN_ISOLATION_ENABLED_BY_DEFAULT = false`):
 * - No user-visible setting, experimental flag, or settings file change.
 * - Honored ONLY in unpackaged builds when `CLUBHOUSE_TEST_PLUGIN_ISOLATED_RUNTIME === '1'`,
 *   mirroring the dev/E2E env gate in `plugin-isolation-probe.ts`.
 *
 * When enabled:
 * - Registers the `clubhouse-plugin-sandbox:` protocol handler (one opaque host per
 *   activation) serving `/runtime.html`, `/__clubhouse_runtime/bootstrap.js`,
 *   `/__clubhouse_runtime/shims/*.js`, and realpath-checked plugin module files.
 * - Attaches strict CSP response headers to every document, bootstrap, shim, and module.
 * - Installs deny-all permission & download guards scoped to `clubhouse-plugin-sandbox:`.
 * - Mints per-activation `PluginBroker` ports and relays `port2` once to the host renderer.
 * - Tracks each active runtime with `PluginIsolationWatchdog` (hang, CPU, memory budgets).
 */
import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { app, net, session, type Session, type WebContents } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { isValidPluginId } from '../../shared/manifest-validator';
import {
  buildPluginSandboxModuleUrl,
  buildPluginSandboxOrigin,
  buildPluginSandboxRuntimeUrl,
  isPluginSandboxUrl,
  isValidPluginSandboxHost,
  PLUGIN_ISOLATED_PORT_CHANNEL,
  PLUGIN_SANDBOX_BOOTSTRAP_PATH,
  PLUGIN_SANDBOX_PROTOCOL_SCHEME,
  PLUGIN_SANDBOX_RUNTIME_PATH,
  PLUGIN_SANDBOX_SHIM_PATHS,
} from '../../shared/plugin-protocol-url';
import {
  PLUGIN_ISOLATION_RETIRE_MESSAGES,
  type IsolatedPluginActivateRequest,
  type IsolatedPluginActivateResponse,
  type IsolatedPluginRetiredEvent,
  type PluginIsolationRetireReason,
} from '../../shared/plugin-isolation-runtime-types';
import type { PluginBrokerRevokeReason } from '../../shared/plugin-broker-protocol';
import {
  pluginSandboxAssetResponseHeaders,
  pluginSandboxRuntimeDocumentResponseHeaders,
  pluginSandboxScriptResponseHeaders,
  resolvePluginSandboxModulePath,
} from '../plugin-protocol';
import { isPluginIsolationProbeEnabled } from '../plugin-isolation-probe';
import { appLog } from './log-service';
import { resolveRealPath } from './path-sandbox';
import { hasBrokerPermission, pluginBroker, type PluginBroker } from './plugin-broker';
import { registerPluginBrokerDataMethods } from './plugin-broker-data';
import { registerPluginBrokerHostMethods } from './plugin-broker-host';
import { discoverCommunityPlugins, getCommunityPluginsDir } from './plugin-discovery';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import { getGlobalPluginDataDir } from './plugin-storage';
import { asWatchdogOwner, PluginIsolationWatchdog } from './plugin-isolation-watchdog';

declare const PLUGIN_SANDBOX_RUNTIME_WEBPACK_ENTRY: string | undefined;

/**
 * Internal gate: ALWAYS false in production.
 * There is no user-visible setting or experimental flag for this gate in step 4.
 */
export const PLUGIN_ISOLATION_ENABLED_BY_DEFAULT = false;

/** Unpackaged dev/E2E-only env gate mirroring `CLUBHOUSE_TEST_PLUGIN_ISOLATION_PROBE`. */
export const PLUGIN_ISOLATED_RUNTIME_ENV = 'CLUBHOUSE_TEST_PLUGIN_ISOLATED_RUNTIME';

/** True iff the unpackaged dev/E2E isolated runtime gate is active. */
export function isPluginIsolatedRuntimeEnabled(): boolean {
  if (PLUGIN_ISOLATION_ENABLED_BY_DEFAULT) return true;
  return Boolean(app && !app.isPackaged && process.env[PLUGIN_ISOLATED_RUNTIME_ENV] === '1');
}

export const RUNTIME_IMPORT_MAP_JSON = JSON.stringify({
  imports: {
    react: PLUGIN_SANDBOX_SHIM_PATHS.react,
    'react-dom': PLUGIN_SANDBOX_SHIM_PATHS['react-dom'],
    'react-dom/client': PLUGIN_SANDBOX_SHIM_PATHS['react-dom/client'],
    'react/jsx-runtime': PLUGIN_SANDBOX_SHIM_PATHS['react/jsx-runtime'],
  },
});

/** Static SHA-256 base64 digest of `RUNTIME_IMPORT_MAP_JSON` for CSP `script-src 'sha256-...'`. */
export const RUNTIME_IMPORT_MAP_SHA256 = createHash('sha256')
  .update(RUNTIME_IMPORT_MAP_JSON, 'utf8')
  .digest('base64');

const SHIM_PATH_TO_FILENAME: Readonly<Record<string, string>> = {
  [PLUGIN_SANDBOX_SHIM_PATHS.react]: 'react.js',
  [PLUGIN_SANDBOX_SHIM_PATHS['react-dom']]: 'react-dom.js',
  [PLUGIN_SANDBOX_SHIM_PATHS['react-dom/client']]: 'react-dom-client.js',
  [PLUGIN_SANDBOX_SHIM_PATHS['react/jsx-runtime']]: 'react-jsx-runtime.js',
};

/**
 * Build the HTML document served at `clubhouse-plugin-sandbox://<opaque-host>/runtime.html`.
 * Contains ONLY the SHA-256-hash-authorized import map and the external bootstrap script
 * (no `nonce` attribute that plugin code could read to inject inline scripts).
 */
export function buildPluginSandboxRuntimeHtml(): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>clubhouse-plugin-runtime</title>
<script type="importmap">${RUNTIME_IMPORT_MAP_JSON}</script>
</head>
<body>
<div id="plugin-runtime-root"></div>
<script src="${PLUGIN_SANDBOX_BOOTSTRAP_PATH}"></script>
</body>
</html>`;
}

export interface IsolatedPluginRegistration {
  readonly activationId: string;
  readonly pluginId: string;
  readonly projectId?: string;
  readonly opaqueHost: string;
  readonly origin: string;
  readonly runtimeUrl: string;
  readonly pluginRoot: string;
  readonly owner: WebContents;
  runtimeNavigationCredit: boolean;
  readonly revokePort: (reason?: PluginBrokerRevokeReason) => boolean;
}

const registrationsByHost = new Map<string, IsolatedPluginRegistration>();
const registrationsByActivation = new Map<string, IsolatedPluginRegistration>();
const ownerCleanupInstalled = new WeakSet<WebContents>();

const watchdog = new PluginIsolationWatchdog();
let runtimeInstalled = false;
let sessionGuardsInstalled = false;

/**
 * One-shot navigation guard check used by `window-security-guards.ts`.
 *
 * Returns `true` ONLY for the initial navigation of a main-registered isolated
 * runtime frame (`clubhouse-plugin-sandbox://<opaque-host>/runtime.html`).
 * Consumes the one-shot credit immediately so plugin-initiated reloads or
 * navigations are always blocked.
 */
export function consumeAllowedIsolatedFrameUrl(url: string): boolean {
  if (!isPluginIsolatedRuntimeEnabled()) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== `${PLUGIN_SANDBOX_PROTOCOL_SCHEME}:`) return false;
  if (parsed.pathname !== PLUGIN_SANDBOX_RUNTIME_PATH) return false;
  if (parsed.search || parsed.hash) return false;
  const reg = registrationsByHost.get(parsed.hostname);
  if (!reg || !reg.runtimeNavigationCredit || reg.runtimeUrl !== url) return false;
  reg.runtimeNavigationCredit = false;
  return true;
}

/** Read the bundled in-frame bootstrap script (`plugin_sandbox_runtime`). */
async function loadRuntimeBootstrapSource(): Promise<string> {
  const entry = typeof PLUGIN_SANDBOX_RUNTIME_WEBPACK_ENTRY === 'string'
    ? PLUGIN_SANDBOX_RUNTIME_WEBPACK_ENTRY
    : undefined;

  if (entry && entry.startsWith('http')) {
    const res = await net.fetch(entry);
    if (!res.ok) throw new Error(`Failed to fetch runtime bootstrap (${res.status})`);
    return res.text();
  }

  const candidatePaths: string[] = [];
  if (entry && entry.startsWith('file://')) {
    const raw = decodeURIComponent(new URL(entry).pathname);
    candidatePaths.push(process.platform === 'win32' && /^\/[A-Za-z]:\//.test(raw) ? raw.slice(1) : raw);
  }
  candidatePaths.push(
    path.resolve(__dirname, '..', 'renderer', 'plugin_sandbox_runtime', 'index.js'),
  );

  for (const candidate of candidatePaths) {
    try {
      return await fs.promises.readFile(candidate, 'utf-8');
    } catch {
      // Try next candidate
    }
  }
  throw new Error('Isolated plugin runtime bootstrap bundle not found');
}

/** Read one of the 4 React import-map shim files shipped with the renderer. */
async function loadShimSource(filename: string): Promise<string> {
  const candidates = [
    path.resolve(__dirname, '..', 'renderer', 'shims', filename),
    path.resolve(__dirname, '..', '..', 'src', 'renderer', 'shims', filename),
  ];
  for (const candidate of candidates) {
    try {
      return await fs.promises.readFile(candidate, 'utf-8');
    } catch {
      // Try next candidate
    }
  }
  throw new Error(`Isolated plugin React shim not found: ${filename}`);
}

export interface HandleSandboxRequestDeps {
  readonly getRegistration?: (opaqueHost: string) => IsolatedPluginRegistration | undefined;
  readonly getPluginsRoot?: () => string;
  readonly realpath?: (p: string) => Promise<string>;
  readonly readFile?: (p: string) => Promise<string>;
  readonly loadBootstrap?: () => Promise<string>;
  readonly loadShim?: (filename: string) => Promise<string>;
}

/**
 * Handle a `clubhouse-plugin-sandbox://` protocol request.
 * Exported with injectable deps so every branch (CSP, import map, shims,
 * traversal refusal, symlink escape refusal, unknown host refusal) is unit-tested.
 */
export async function handleIsolatedSandboxRequest(
  url: string,
  deps: HandleSandboxRequestDeps = {},
): Promise<Response> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return new Response('Not found', { status: 404 });
  }

  if (parsed.protocol !== `${PLUGIN_SANDBOX_PROTOCOL_SCHEME}:`) {
    return new Response('Not found', { status: 404 });
  }
  if (!isValidPluginSandboxHost(parsed.hostname)) {
    return new Response('Not found', { status: 404 });
  }

  const getReg = deps.getRegistration ?? ((host) => registrationsByHost.get(host));
  const registration = getReg(parsed.hostname);
  if (!registration) {
    return new Response('Not found', { status: 404 });
  }

  // 1. Runtime bootstrap HTML document
  if (parsed.pathname === PLUGIN_SANDBOX_RUNTIME_PATH) {
    return new Response(buildPluginSandboxRuntimeHtml(), {
      headers: pluginSandboxRuntimeDocumentResponseHeaders(RUNTIME_IMPORT_MAP_SHA256),
    });
  }

  // 2. Bundled in-frame React + SDK bootstrap chunk
  if (parsed.pathname === PLUGIN_SANDBOX_BOOTSTRAP_PATH) {
    try {
      const source = await (deps.loadBootstrap ?? loadRuntimeBootstrapSource)();
      return new Response(source, { headers: pluginSandboxScriptResponseHeaders() });
    } catch {
      // telemetry-exempt: missing runtime bootstrap returns closed 500 without path details
      appLog('core:plugins', 'error', 'Failed to serve isolated plugin runtime bootstrap');
      return new Response('Unavailable', { status: 500 });
    }
  }

  // 3. Static React import-map shims
  const shimFile = SHIM_PATH_TO_FILENAME[parsed.pathname];
  if (shimFile) {
    try {
      const source = await (deps.loadShim ?? loadShimSource)(shimFile);
      return new Response(source, { headers: pluginSandboxScriptResponseHeaders() });
    } catch {
      // telemetry-exempt: missing shim file returns closed 500 without path details
      appLog('core:plugins', 'error', 'Failed to serve isolated plugin React shim');
      return new Response('Unavailable', { status: 500 });
    }
  }

  // 4. Plugin module/asset files under /v<version>/<relative-path>, realpath-checked within pluginRoot + pluginsRoot
  try {
    const realpathFn = deps.realpath ?? ((p: string) => fs.promises.realpath(p));
    const readFileFn = deps.readFile ?? ((p: string) => fs.promises.readFile(p, 'utf-8'));
    const pluginsRoot = (deps.getPluginsRoot ?? getCommunityPluginsDir)();

    const realPath = await resolvePluginSandboxModulePath(
      url,
      registration.pluginRoot,
      pluginsRoot,
      realpathFn,
    );
    const source = await readFileFn(realPath);
    return new Response(source, { headers: pluginSandboxAssetResponseHeaders(realPath) });
  } catch (err) {
    appLog('core:plugins', 'warn', 'clubhouse-plugin-sandbox: request denied', {
      meta: {
        pluginId: registration.pluginId,
        reason: err instanceof Error && err.message.startsWith('Access denied') ? 'access_denied' : 'not_found',
      },
    });
    return new Response('Not found', { status: 404 });
  }
}

/**
 * Install deny-all permission & download guards for `clubhouse-plugin-sandbox:`
 * frames on `ses` without altering permissions or downloads for trusted host
 * documents.
 */
export function installPluginSandboxSessionGuards(ses: Session): void {
  ses.setPermissionRequestHandler((_webContents, _permission, callback, details) => {
    const requestingUrl = (details as { requestingUrl?: string } | undefined)?.requestingUrl;
    const securityOrigin = (details as { securityOrigin?: string } | undefined)?.securityOrigin;
    if (isPluginSandboxUrl(requestingUrl) || isPluginSandboxUrl(securityOrigin)) {
      appLog('core:security', 'warn', 'Denied permission request from isolated plugin frame');
      callback(false);
      return;
    }
    callback(true);
  });

  ses.setPermissionCheckHandler((_webContents, _permission, requestingOrigin, details) => {
    const securityOrigin = (details as { securityOrigin?: string } | undefined)?.securityOrigin;
    if (isPluginSandboxUrl(requestingOrigin) || isPluginSandboxUrl(securityOrigin)) {
      return false;
    }
    return true;
  });

  if (typeof ses.setDevicePermissionHandler === 'function') {
    ses.setDevicePermissionHandler((details) => {
      if (isPluginSandboxUrl(details?.origin)) {
        return false;
      }
      return false;
    });
  }

  ses.on('will-download', (event, item) => {
    const url = typeof item?.getURL === 'function' ? item.getURL() : '';
    const chain = typeof item?.getURLChain === 'function' ? item.getURLChain() : [];
    if (isPluginSandboxUrl(url) || chain.some((entry) => isPluginSandboxUrl(entry))) {
      appLog('core:security', 'warn', 'Blocked download initiated from isolated plugin frame');
      event.preventDefault();
      if (typeof item?.cancel === 'function') item.cancel();
    }
  });
}

/**
 * Install the main-process isolated plugin runtime host when the dev/E2E env
 * gate is active. Completely dormant (no-op) in production and whenever the
 * env gate is unset.
 */
export function installPluginIsolatedRuntime(broker: PluginBroker = pluginBroker): void {
  if (!isPluginIsolatedRuntimeEnabled()) return;
  if (isPluginIsolationProbeEnabled()) return;
  if (runtimeInstalled) return;
  runtimeInstalled = true;

  broker.setEnabled(true);
  registerPluginBrokerDataMethods(broker);
  registerPluginBrokerHostMethods(broker);

  session.defaultSession.protocol.handle(PLUGIN_SANDBOX_PROTOCOL_SCHEME, (request) =>
    handleIsolatedSandboxRequest(request.url),
  );

  if (!sessionGuardsInstalled) {
    sessionGuardsInstalled = true;
    installPluginSandboxSessionGuards(session.defaultSession);
  }
}

function generateOpaqueHost(): string {
  return `p-${randomBytes(12).toString('hex')}`;
}

function computePluginDataDir(pluginId: string, projectId?: string): string {
  const base = path.join(getGlobalPluginDataDir(), pluginId);
  return projectId ? path.join(base, 'files', projectId) : path.join(base, 'files');
}

function computePluginWorkspaceRoot(pluginId: string): string {
  return path.join(getGlobalPluginDataDir(), pluginId, 'workspace');
}

async function isCanonicalGlobalPluginSubdir(
  candidateDir: string,
  relativeSegments: readonly string[],
): Promise<boolean> {
  const normGlobalRoot = path.resolve(getGlobalPluginDataDir());
  const realGlobalRoot = await resolveRealPath(normGlobalRoot).catch((): null => null);
  if (realGlobalRoot === null) return false;
  const expected = path.join(realGlobalRoot, ...relativeSegments);
  const actual = await resolveRealPath(path.resolve(candidateDir)).catch((): null => null);
  if (actual === null) return false;
  return process.platform === 'win32'
    ? path.resolve(actual).toLowerCase() === path.resolve(expected).toLowerCase()
    : path.resolve(actual) === path.resolve(expected);
}

function ensureOwnerCleanup(owner: WebContents): void {
  if (ownerCleanupInstalled.has(owner)) return;
  ownerCleanupInstalled.add(owner);
  const cleanup = () => {
    for (const reg of Array.from(registrationsByActivation.values())) {
      if (reg.owner === owner) {
        deactivateIsolatedPlugin(reg.activationId, 'shutdown');
      }
    }
  };
  owner.once('destroyed', cleanup);
  owner.once('render-process-gone', cleanup);
}

function handleWatchdogRetire(
  activationId: string,
  pluginId: string,
  reason: PluginIsolationRetireReason,
): void {
  const reg = registrationsByActivation.get(activationId);
  if (!reg) return;
  registrationsByActivation.delete(activationId);
  registrationsByHost.delete(reg.opaqueHost);
  reg.revokePort('watchdog');

  if (!reg.owner.isDestroyed()) {
    const payload: IsolatedPluginRetiredEvent = {
      activationId,
      pluginId,
      reason,
      message: PLUGIN_ISOLATION_RETIRE_MESSAGES[reason],
    };
    try {
      reg.owner.send(IPC.PLUGIN.ISOLATED_RETIRED, payload);
    } catch {
      // telemetry-exempt: best-effort retirement notice when host window is closing
    }
  }
}

/**
 * Prepare an isolated community plugin activation in main:
 * - Refuses when the internal gate is off or for built-in / untrusted plugins
 * - Resolves `pluginRoot` and `manifest.main` strictly from main-process disk discovery
 * - Mints a `PluginBroker` port bound to `pluginId` (and optional `projectId`)
 * - Registers a fresh opaque host + one-shot navigation credit
 * - Relays `port2` once to `owner` via `owner.postMessage`
 * - Starts watchdog tracking
 */
export async function activateIsolatedPlugin(
  owner: WebContents,
  req: IsolatedPluginActivateRequest,
  broker: PluginBroker = pluginBroker,
): Promise<IsolatedPluginActivateResponse> {
  if (!isPluginIsolatedRuntimeEnabled()) {
    throw new Error('Isolated plugin runtime is disabled');
  }
  if (!isValidPluginId(req.pluginId)) {
    throw new Error('Invalid plugin ID');
  }
  if (
    req.projectId !== undefined
    && (
      req.projectId.length === 0
      || req.projectId === '.'
      || req.projectId === '..'
      || /[/\\\0]/.test(req.projectId)
    )
  ) {
    throw new Error('Invalid project ID');
  }
  if (pluginManifestRegistry.isBuiltinPluginId(req.pluginId)) {
    throw new Error('Built-in plugins do not run in isolated frames');
  }

  // Always derive pluginRoot and manifest.main from trusted main-process disk discovery.
  const discovered = (await discoverCommunityPlugins()).find((p) => p.manifest.id === req.pluginId);
  if (!discovered) {
    throw new Error('Plugin not found on disk');
  }
  const manifest = pluginManifestRegistry.getManifest(req.pluginId);
  if (!manifest) {
    throw new Error('Plugin manifest is not registered');
  }

  const activationId = randomUUID();
  const minted = broker.mintPort({
    pluginId: req.pluginId,
    projectId: req.projectId,
    activationId,
  });

  const opaqueHost = generateOpaqueHost();
  const origin = buildPluginSandboxOrigin(opaqueHost);
  const runtimeUrl = buildPluginSandboxRuntimeUrl(opaqueHost);
  const mainRelative = (manifest.main || 'main.js').replace(/^\.\//, '');
  const version = typeof req.version === 'number' && Number.isFinite(req.version)
    ? Math.floor(req.version)
    : Date.now();
  const entryUrl = buildPluginSandboxModuleUrl(opaqueHost, mainRelative, version);

  const reg: IsolatedPluginRegistration = {
    activationId,
    pluginId: req.pluginId,
    projectId: req.projectId,
    opaqueHost,
    origin,
    runtimeUrl,
    pluginRoot: discovered.pluginPath,
    owner,
    runtimeNavigationCredit: true,
    revokePort: minted.revoke,
  };

  registrationsByHost.set(opaqueHost, reg);
  registrationsByActivation.set(activationId, reg);
  ensureOwnerCleanup(owner);

  try {
    // Relay port2 once to the trusted host window's preload -> main world -> runtime iframe.
    owner.postMessage(
      PLUGIN_ISOLATED_PORT_CHANNEL,
      { activationId, pluginId: req.pluginId, opaqueHost },
      [minted.port as unknown as Electron.MessagePortMain],
    );
  } catch (err) {
    registrationsByHost.delete(opaqueHost);
    registrationsByActivation.delete(activationId);
    minted.revoke('manual');
    throw err;
  }

  watchdog.track({
    activationId,
    pluginId: req.pluginId,
    origin,
    owner: asWatchdogOwner(owner),
    onRetire: handleWatchdogRetire,
  });

  const dataDir = computePluginDataDir(req.pluginId, req.projectId);
  const workspaceRoot = computePluginWorkspaceRoot(req.pluginId);

  // Auto-create main-computed data and workspace directories before activate()
  // so isolated community plugins never need legacy renderer-side mkdir IPC.
  // Verify each directory canonically sits under getGlobalPluginDataDir() before
  // creating it so a pre-planted symlink cannot redirect mkdir outside the root.
  if (hasBrokerPermission(manifest, 'files')) {
    try {
      const dataSegments = req.projectId ? [req.pluginId, 'files', req.projectId] : [req.pluginId, 'files'];
      if (await isCanonicalGlobalPluginSubdir(dataDir, dataSegments)) {
        await fs.promises.mkdir(dataDir, { recursive: true });
      } else {
        appLog('core:plugins', 'warn', 'Refused to create isolated plugin data directory outside plugin data root');
      }
    } catch {
      // telemetry-exempt: best-effort data directory creation before activation
      appLog('core:plugins', 'warn', 'Failed to create isolated plugin data directory');
    }
  }
  if (hasBrokerPermission(manifest, 'workspace')) {
    try {
      if (await isCanonicalGlobalPluginSubdir(workspaceRoot, [req.pluginId, 'workspace'])) {
        await fs.promises.mkdir(workspaceRoot, { recursive: true });
      } else {
        appLog('core:plugins', 'warn', 'Refused to create isolated plugin workspace directory outside plugin data root');
      }
    } catch {
      // telemetry-exempt: best-effort workspace directory creation before activation
      appLog('core:plugins', 'warn', 'Failed to create isolated plugin workspace directory');
    }
  }

  return {
    activationId,
    opaqueHost,
    origin,
    runtimeUrl,
    entryUrl,
    dataDir,
    workspaceRoot,
  };
}

/** Tear down one isolated plugin activation: stop watchdog, unregister host, revoke port. */
export function deactivateIsolatedPlugin(
  activationId: string,
  reason: PluginBrokerRevokeReason = 'manual',
): boolean {
  const reg = registrationsByActivation.get(activationId);
  if (!reg) return false;
  registrationsByActivation.delete(activationId);
  registrationsByHost.delete(reg.opaqueHost);
  watchdog.untrack(activationId);
  reg.revokePort(reason);
  return true;
}

/** Tear down all active isolated activations for a specific plugin (e.g. disable/uninstall/update). */
export function deactivateIsolatedPluginByPluginId(
  pluginId: string,
  reason: PluginBrokerRevokeReason,
  projectId?: string,
): number {
  let count = 0;
  for (const reg of Array.from(registrationsByActivation.values())) {
    if (reg.pluginId !== pluginId) continue;
    if (projectId !== undefined && reg.projectId !== projectId) continue;
    if (deactivateIsolatedPlugin(reg.activationId, reason)) count++;
  }
  return count;
}

/** Tear down all isolated plugin runtimes (safe mode, external-disabled, app shutdown). */
export function shutdownPluginIsolatedRuntime(reason: PluginBrokerRevokeReason = 'shutdown'): number {
  let count = 0;
  for (const activationId of Array.from(registrationsByActivation.keys())) {
    if (deactivateIsolatedPlugin(activationId, reason)) count++;
  }
  watchdog.stopAll();
  return count;
}

/** @internal — test inspection and cleanup helpers */
export const _pluginIsolatedRuntimeTesting = {
  registrationsByHost,
  registrationsByActivation,
  watchdog,
  reset(): void {
    shutdownPluginIsolatedRuntime('manual');
    runtimeInstalled = false;
    sessionGuardsInstalled = false;
  },
};
