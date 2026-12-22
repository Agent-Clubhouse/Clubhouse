/**
 * Main-process unit tests for the isolated plugin runtime host, sandbox
 * protocol handler, session guards, resource budget, watchdog, and broker
 * lifecycle hook wiring (#4939 step 4).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

const {
  mockApp,
  mockHandleProtocol,
  mockSetPermReq,
  mockSetPermCheck,
  mockSetDevicePerm,
  mockSessionOn,
  mockDiscoverCommunity,
  mockResolveRealPath,
} = vi.hoisted(() => ({
  mockApp: {
    isPackaged: false,
    getPath: vi.fn(() => '/tmp/clubhouse-home'),
    getAppMetrics: vi.fn(() => []),
  },
  mockHandleProtocol: vi.fn(),
  mockSetPermReq: vi.fn(),
  mockSetPermCheck: vi.fn(),
  mockSetDevicePerm: vi.fn(),
  mockSessionOn: vi.fn(),
  mockDiscoverCommunity: vi.fn(async () => []),
  mockResolveRealPath: vi.fn(async (p: string) => path.resolve(p)),
}));

vi.mock('electron', () => ({
  app: mockApp,
  net: { fetch: vi.fn() },
  session: {
    defaultSession: {
      protocol: { handle: mockHandleProtocol },
      setPermissionRequestHandler: mockSetPermReq,
      setPermissionCheckHandler: mockSetPermCheck,
      setDevicePermissionHandler: mockSetDevicePerm,
      on: mockSessionOn,
    },
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
    fromWebContents: vi.fn(() => ({ isDestroyed: () => false })),
  },
  MessageChannelMain: class MockMessageChannelMain {
    port1 = { on: vi.fn(), removeListener: vi.fn(), start: vi.fn(), postMessage: vi.fn(), close: vi.fn() };
    port2 = { on: vi.fn(), removeListener: vi.fn(), start: vi.fn(), postMessage: vi.fn(), close: vi.fn() };
  },
  shell: { openExternal: vi.fn(async () => {}) },
}));

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./plugin-discovery', () => ({
  discoverCommunityPlugins: mockDiscoverCommunity,
  getCommunityPluginsDir: () => path.resolve('/tmp/clubhouse-home/.clubhouse/plugins'),
}));
vi.mock('./path-sandbox', () => ({
  resolveRealPath: mockResolveRealPath,
}));

import {
  PLUGIN_ISOLATION_ENABLED_BY_DEFAULT,
  PLUGIN_ISOLATED_RUNTIME_ENV,
  RUNTIME_IMPORT_MAP_JSON,
  RUNTIME_IMPORT_MAP_SHA256,
  isPluginIsolatedRuntimeEnabled,
  installPluginIsolatedRuntime,
  handleIsolatedSandboxRequest,
  installPluginSandboxSessionGuards,
  activateIsolatedPlugin,
  deactivateIsolatedPlugin,
  consumeAllowedIsolatedFrameUrl,
  _pluginIsolatedRuntimeTesting,
} from './plugin-isolation-runtime';
import { PluginIsolationBudget } from './plugin-isolation-budget';
import { PluginIsolationWatchdog } from './plugin-isolation-watchdog';
import { PluginBroker } from './plugin-broker';
import { PLUGIN_SANDBOX_CSP, PluginSandboxAccessDeniedError, resolvePluginSandboxModulePath } from '../plugin-protocol';
import { appLog } from './log-service';
import {
  buildPluginSandboxModuleUrl,
  buildPluginSandboxRuntimeUrl,
  PLUGIN_ISOLATED_PORT_CHANNEL,
  PLUGIN_SANDBOX_BOOTSTRAP_PATH,
  PLUGIN_SANDBOX_SHIM_PATHS,
} from '../../shared/plugin-protocol-url';
import type { PluginManifest } from '../../shared/plugin-types';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import { applyWindowSecurityGuards } from '../window-security-guards';
import { shell } from 'electron';

describe('plugin-isolation-runtime (main side, #4939 step 4)', () => {
  const prevEnv = process.env[PLUGIN_ISOLATED_RUNTIME_ENV];

  beforeEach(() => {
    vi.clearAllMocks();
    mockApp.isPackaged = false;
    delete process.env[PLUGIN_ISOLATED_RUNTIME_ENV];
    _pluginIsolatedRuntimeTesting.reset();
    pluginManifestRegistry.clear();
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env[PLUGIN_ISOLATED_RUNTIME_ENV];
    else process.env[PLUGIN_ISOLATED_RUNTIME_ENV] = prevEnv;
    _pluginIsolatedRuntimeTesting.reset();
    pluginManifestRegistry.clear();
  });

  it('is strictly dormant by default and in packaged builds', () => {
    expect(PLUGIN_ISOLATION_ENABLED_BY_DEFAULT).toBe(false);
    expect(isPluginIsolatedRuntimeEnabled()).toBe(false);

    const broker = new PluginBroker();
    installPluginIsolatedRuntime(broker);
    expect(broker.isEnabled()).toBe(false);
    expect(mockHandleProtocol).not.toHaveBeenCalled();
    expect(mockSetPermReq).not.toHaveBeenCalled();

    // Packaged build ignores the dev env gate
    process.env[PLUGIN_ISOLATED_RUNTIME_ENV] = '1';
    mockApp.isPackaged = true;
    expect(isPluginIsolatedRuntimeEnabled()).toBe(false);
    installPluginIsolatedRuntime(broker);
    expect(broker.isEnabled()).toBe(false);
    expect(mockHandleProtocol).not.toHaveBeenCalled();
  });

  it('refuses activateIsolatedPlugin when dormant', async () => {
    const fakeOwner = { postMessage: vi.fn(), once: vi.fn(), isDestroyed: () => false } as never;
    await expect(
      activateIsolatedPlugin(fakeOwner, { pluginId: 'demo-plugin' }),
    ).rejects.toThrow('Isolated plugin runtime is disabled');
  });

  it('serves runtime.html with strict CSP + import map, bootstrap, shims, and realpath-checked modules', async () => {
    const pluginsRoot = path.resolve('/tmp/clubhouse-home/.clubhouse/plugins');
    const pluginRoot = path.join(pluginsRoot, 'my-plugin');
    const opaqueHost = 'p-aabbccdd1122';

    const reg = {
      activationId: 'act-1',
      pluginId: 'my-plugin',
      opaqueHost,
      origin: `clubhouse-plugin-sandbox://${opaqueHost}`,
      runtimeUrl: buildPluginSandboxRuntimeUrl(opaqueHost),
      pluginRoot,
      owner: {} as never,
      runtimeNavigationCredit: true,
      revokePort: vi.fn(() => true),
    };

    const deps = {
      getRegistration: (host: string) => (host === opaqueHost ? reg : undefined),
      getPluginsRoot: () => pluginsRoot,
      realpath: async (p: string) => path.resolve(p),
      readFile: async (p: string) => `// served: ${path.basename(p)}`,
      loadBootstrap: async () => '// bootstrap-bundle',
      loadShim: async (file: string) => `// shim: ${file}`,
    };

    // 1. Unknown host -> 404
    const unknownRes = await handleIsolatedSandboxRequest(
      'clubhouse-plugin-sandbox://p-unknown/runtime.html',
      deps,
    );
    expect(unknownRes.status).toBe(404);

    // 2. /runtime.html -> CSP with static sha256 hash (no readable nonce) + import map + external bootstrap script
    const expectedSha256 = createHash('sha256')
      .update(RUNTIME_IMPORT_MAP_JSON, 'utf8')
      .digest('base64');
    expect(RUNTIME_IMPORT_MAP_SHA256).toBe(expectedSha256);

    const docRes = await handleIsolatedSandboxRequest(reg.runtimeUrl, deps);
    expect(docRes.status).toBe(200);
    const docCsp = docRes.headers.get('content-security-policy')!;
    expect(docCsp).toContain("default-src 'self'");
    expect(docCsp).toContain(`'sha256-${expectedSha256}'`);
    expect(docCsp).toContain("connect-src 'none'");
    expect(docCsp).toContain("frame-src 'none'");
    expect(docCsp).toContain("object-src 'none'");
    expect(docCsp).not.toContain('nonce-');
    expect(docCsp).not.toContain('unsafe-inline');
    expect(docCsp).not.toContain('unsafe-eval');
    const html = await docRes.text();
    expect(html).toContain(`<script type="importmap">${RUNTIME_IMPORT_MAP_JSON}</script>`);
    expect(html).not.toContain('nonce=');
    expect(html).toContain(PLUGIN_SANDBOX_SHIM_PATHS.react);
    expect(html).toContain(PLUGIN_SANDBOX_SHIM_PATHS['react-dom']);
    expect(html).toContain(PLUGIN_SANDBOX_SHIM_PATHS['react/jsx-runtime']);
    expect(html).toContain(`<script src="${PLUGIN_SANDBOX_BOOTSTRAP_PATH}"></script>`);

    // 3. Bootstrap & shims -> strict PLUGIN_SANDBOX_CSP
    const bootRes = await handleIsolatedSandboxRequest(`${reg.origin}${PLUGIN_SANDBOX_BOOTSTRAP_PATH}`, deps);
    expect(bootRes.status).toBe(200);
    expect(bootRes.headers.get('content-security-policy')).toBe(PLUGIN_SANDBOX_CSP);
    expect(await bootRes.text()).toBe('// bootstrap-bundle');

    const shimRes = await handleIsolatedSandboxRequest(`${reg.origin}${PLUGIN_SANDBOX_SHIM_PATHS.react}`, deps);
    expect(shimRes.status).toBe(200);
    expect(shimRes.headers.get('content-security-policy')).toBe(PLUGIN_SANDBOX_CSP);
    expect(await shimRes.text()).toBe('// shim: react.js');

    // 4. Valid in-plugin module -> served with strict CSP
    const modUrl = buildPluginSandboxModuleUrl(opaqueHost, 'dist/main.js', 42);
    const modRes = await handleIsolatedSandboxRequest(modUrl, deps);
    expect(modRes.status).toBe(200);
    expect(modRes.headers.get('content-security-policy')).toBe(PLUGIN_SANDBOX_CSP);
    expect(await modRes.text()).toBe('// served: main.js');

    // 5. Path traversal attempt -> 404
    const travRes = await handleIsolatedSandboxRequest(
      `${reg.origin}/v42/%2e%2e/other-plugin/secret.js`,
      deps,
    );
    expect(travRes.status).toBe(404);

    // 6. Symlink escaping pluginRoot -> 404
    const escapingRes = await handleIsolatedSandboxRequest(modUrl, {
      ...deps,
      realpath: async (p: string) => {
        if (path.resolve(p) === pluginRoot || path.resolve(p) === pluginsRoot) return path.resolve(p);
        return path.join(pluginsRoot, 'other-plugin', 'stolen.js');
      },
    });
    expect(escapingRes.status).toBe(404);
  });

  it('resolvePluginSandboxModulePath rejects symlink escapes outside pluginRoot and pluginsRoot', async () => {
    const pluginsRoot = path.resolve('/tmp/plugins');
    const pluginRoot = path.join(pluginsRoot, 'alpha');
    const url = buildPluginSandboxModuleUrl('p-alpha01', 'dist/main.js', 1);

    const rejection = resolvePluginSandboxModulePath(url, pluginRoot, pluginsRoot, async (p) => {
      if (path.resolve(p) === pluginRoot || path.resolve(p) === pluginsRoot) return path.resolve(p);
      return '/etc/passwd';
    });
    await expect(rejection).rejects.toThrow(PluginSandboxAccessDeniedError);
    await expect(rejection).rejects.toThrow(/Access denied/);
  });

  it('logs access_denied for sandbox root escapes and not_found for unrelated readFile errors', async () => {
    const pluginsRoot = path.resolve('/tmp/clubhouse-home/.clubhouse/plugins');
    const pluginRoot = path.join(pluginsRoot, 'my-plugin');
    const opaqueHost = 'p-aabbccdd1122';
    const reg = {
      activationId: 'act-1',
      pluginId: 'my-plugin',
      opaqueHost,
      origin: `clubhouse-plugin-sandbox://${opaqueHost}`,
      runtimeUrl: buildPluginSandboxRuntimeUrl(opaqueHost),
      pluginRoot,
      owner: {} as never,
      runtimeNavigationCredit: true,
      revokePort: vi.fn(() => true),
    };
    const modUrl = buildPluginSandboxModuleUrl(opaqueHost, 'dist/main.js', 42);
    const baseDeps = {
      getRegistration: (host: string) => (host === opaqueHost ? reg : undefined),
      getPluginsRoot: () => pluginsRoot,
      realpath: async (p: string) => path.resolve(p),
      readFile: async (p: string) => `// served: ${path.basename(p)}`,
    };

    const escapedRes = await handleIsolatedSandboxRequest(modUrl, {
      ...baseDeps,
      realpath: async (p: string) => {
        if (path.resolve(p) === pluginRoot || path.resolve(p) === pluginsRoot) return path.resolve(p);
        return path.join(pluginsRoot, 'other-plugin', 'stolen.js');
      },
    });
    expect(escapedRes.status).toBe(404);
    expect(appLog).toHaveBeenCalledWith('core:plugins', 'warn', 'clubhouse-plugin-sandbox: request denied', {
      meta: { pluginId: 'my-plugin', reason: 'access_denied' },
    });

    vi.mocked(appLog).mockClear();

    const readFailRes = await handleIsolatedSandboxRequest(modUrl, {
      ...baseDeps,
      readFile: async () => {
        throw new Error('Access denied: unrelated');
      },
    });
    expect(readFailRes.status).toBe(404);
    expect(appLog).toHaveBeenCalledWith('core:plugins', 'warn', 'clubhouse-plugin-sandbox: request denied', {
      meta: { pluginId: 'my-plugin', reason: 'not_found' },
    });
  });

  it('installs a download guard scoped to clubhouse-plugin-sandbox: and leaves permissions to the app handlers', () => {
    let downloadHandler: (...args: any[]) => void;

    const fakeSession = {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setDevicePermissionHandler: vi.fn(),
      on: vi.fn((event, fn) => { if (event === 'will-download') downloadHandler = fn; }),
    };

    installPluginSandboxSessionGuards(fakeSession as never);

    // Permission handlers on this session belong to app-permissions.ts.
    expect(fakeSession.setPermissionRequestHandler).not.toHaveBeenCalled();
    expect(fakeSession.setPermissionCheckHandler).not.toHaveBeenCalled();
    expect(fakeSession.setDevicePermissionHandler).not.toHaveBeenCalled();

    // Downloads from sandbox origin -> cancelled & prevented
    const dlEvent = { preventDefault: vi.fn() };
    const dlItem = {
      getURL: () => 'clubhouse-plugin-sandbox://p-123/v1/payload.exe',
      getURLChain: () => ['clubhouse-plugin-sandbox://p-123/v1/payload.exe'],
      cancel: vi.fn(),
    };
    downloadHandler!(dlEvent, dlItem);
    expect(dlEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(dlItem.cancel).toHaveBeenCalledTimes(1);

    // Normal host downloads -> untouched
    const hostDlEvent = { preventDefault: vi.fn() };
    const hostDlItem = {
      getURL: () => 'https://example.com/file.zip',
      getURLChain: () => ['https://example.com/file.zip'],
      cancel: vi.fn(),
    };
    downloadHandler!(hostDlEvent, hostDlItem);
    expect(hostDlEvent.preventDefault).not.toHaveBeenCalled();
    expect(hostDlItem.cancel).not.toHaveBeenCalled();
  });

  it('blocks popups from isolated sandbox frames without calling shell.openExternal, and enforces one-shot navigation credit', async () => {
    process.env[PLUGIN_ISOLATED_RUNTIME_ENV] = '1';

    const listeners = new Map<string, (...args: any[]) => void>();
    let windowOpenHandler!: (details: { url: string; referrer?: { url: string } }) => { action: string };
    const fakeWebContents = {
      on: vi.fn((event: string, fn: (...args: any[]) => void) => { listeners.set(event, fn); }),
      once: vi.fn(),
      setWindowOpenHandler: vi.fn((fn) => { windowOpenHandler = fn; }),
      postMessage: vi.fn(),
      isDestroyed: () => false,
      getOSProcessId: () => 1000,
      mainFrame: { osProcessId: 1000, framesInSubtree: [] },
    };
    const fakeWin = { webContents: fakeWebContents } as never;

    applyWindowSecurityGuards(fakeWin, 'file:///app/index.html');

    // Popup from sandbox frame is denied AND does NOT open external browser
    const sandboxPopup = windowOpenHandler({
      url: 'https://evil.example/',
      referrer: { url: 'clubhouse-plugin-sandbox://p-abc/runtime.html' },
    });
    expect(sandboxPopup).toEqual({ action: 'deny' });
    expect(shell.openExternal).not.toHaveBeenCalled();

    // Activate a plugin to test one-shot navigation credit
    const broker = new PluginBroker({
      enabled: true,
      liveness: {
        isSafeModeActive: () => false,
        isExternalPluginsEnabled: () => true,
        getManifest: () => ({
          id: 'nav-plugin',
          name: 'Nav Plugin',
          version: '1.0.0',
          engine: { api: 0.9 },
          scope: 'app',
          main: 'dist/main.js',
          permissions: [],
        }),
        isBuiltinPlugin: () => false,
        isPluginEnabled: () => true,
        isPluginPendingApproval: () => false,
      },
    });
    vi.spyOn(pluginManifestRegistry, 'getManifest').mockReturnValue({
      id: 'nav-plugin',
      name: 'Nav Plugin',
      version: '1.0.0',
      engine: { api: 0.9 },
      scope: 'app',
      main: 'dist/main.js',
      permissions: [],
    });
    vi.spyOn(pluginManifestRegistry, 'getOwnedPluginRoot').mockResolvedValue('/tmp/clubhouse-home/.clubhouse/plugins/nav-plugin');

    const prep = await activateIsolatedPlugin(fakeWebContents as never, { pluginId: 'nav-plugin' }, broker);
    expect(fakeWebContents.postMessage).toHaveBeenCalledWith(
      PLUGIN_ISOLATED_PORT_CHANNEL,
      expect.objectContaining({ activationId: prep.activationId, pluginId: 'nav-plugin' }),
      expect.any(Array),
    );

    // First will-frame-navigate for exact runtimeUrl succeeds (consumes one-shot credit)
    const navHandler = listeners.get('will-frame-navigate')!;
    const firstNav = { isMainFrame: false, url: prep.runtimeUrl, preventDefault: vi.fn() };
    navHandler(firstNav);
    expect(firstNav.preventDefault).not.toHaveBeenCalled();

    // Second navigation (reload or plugin-initiated navigation) is blocked!
    const secondNav = { isMainFrame: false, url: prep.runtimeUrl, preventDefault: vi.fn() };
    navHandler(secondNav);
    expect(secondNav.preventDefault).toHaveBeenCalledTimes(1);

    // Arbitrary URL on same origin is blocked!
    const otherNav = { isMainFrame: false, url: `${prep.origin}/other.html`, preventDefault: vi.fn() };
    navHandler(otherNav);
    expect(otherNav.preventDefault).toHaveBeenCalledTimes(1);

    // Direct helper also returns false once credit is consumed
    expect(consumeAllowedIsolatedFrameUrl(prep.runtimeUrl)).toBe(false);

    deactivateIsolatedPlugin(prep.activationId);
    expect(broker.getActivePortCount('nav-plugin')).toBe(0);
  });

  it('serves a plugin from the folder its registered manifest came from', async () => {
    process.env[PLUGIN_ISOLATED_RUNTIME_ENV] = '1';
    const owner = {
      on: vi.fn(),
      once: vi.fn(),
      postMessage: vi.fn(),
      isDestroyed: () => false,
      getOSProcessId: () => 1000,
      mainFrame: { osProcessId: 1000, framesInSubtree: [] },
    };
    const manifest: PluginManifest = { id: 'shared-id', name: 'Shared', version: '1.0.0', engine: { api: 0.9 }, scope: 'app', permissions: [] };
    const broker = new PluginBroker({
      enabled: true,
      liveness: {
        isSafeModeActive: () => false,
        isExternalPluginsEnabled: () => true,
        getManifest: () => manifest,
        isBuiltinPlugin: () => false,
        isPluginEnabled: () => true,
        isPluginPendingApproval: () => false,
      },
    });
    vi.spyOn(pluginManifestRegistry, 'getManifest').mockReturnValue(manifest);
    const ownedRoot = vi.spyOn(pluginManifestRegistry, 'getOwnedPluginRoot').mockResolvedValue('/plugins/owner');

    const prep = await activateIsolatedPlugin(owner as never, { pluginId: 'shared-id' }, broker);
    expect(ownedRoot).toHaveBeenCalledWith('shared-id');
    expect(_pluginIsolatedRuntimeTesting.registrationsByActivation.get(prep.activationId)?.pluginRoot).toBe('/plugins/owner');
    deactivateIsolatedPlugin(prep.activationId);

    ownedRoot.mockResolvedValue(undefined);
    await expect(activateIsolatedPlugin(owner as never, { pluginId: 'shared-id' }, broker)).rejects.toThrow('Plugin not found on disk');
  });

  it('refuses activation mkdir when dataDir or workspaceRoot resolves outside getGlobalPluginDataDir', async () => {
    process.env[PLUGIN_ISOLATED_RUNTIME_ENV] = '1';

    const fakeWebContents = {
      on: vi.fn(),
      once: vi.fn(),
      postMessage: vi.fn(),
      isDestroyed: () => false,
      getOSProcessId: () => 1000,
      mainFrame: { osProcessId: 1000, framesInSubtree: [] },
    };
    const manifest = {
      id: 'sym-plugin',
      name: 'Sym Plugin',
      version: '1.0.0',
      engine: { api: 0.9 },
      scope: 'app' as const,
      main: 'dist/main.js',
      permissions: ['files', 'workspace'] as const,
    };
    const broker = new PluginBroker({
      enabled: true,
      liveness: {
        isSafeModeActive: () => false,
        isExternalPluginsEnabled: () => true,
        getManifest: () => ({ ...manifest, permissions: [...manifest.permissions] }),
        isBuiltinPlugin: () => false,
        isPluginEnabled: () => true,
        isPluginPendingApproval: () => false,
      },
    });
    vi.spyOn(pluginManifestRegistry, 'getManifest').mockReturnValue({
      ...manifest,
      permissions: [...manifest.permissions],
    });
    vi.spyOn(pluginManifestRegistry, 'getOwnedPluginRoot').mockResolvedValue('/tmp/clubhouse-home/.clubhouse/plugins/sym-plugin');

    const poisonedPluginDir = path.resolve('/tmp/clubhouse-home/.clubhouse/plugin-data/sym-plugin');
    const escapedTarget = path.resolve('/tmp/outside-target');
    const mkdirSpy = vi.spyOn(fs.promises, 'mkdir').mockResolvedValue(undefined);
    mockResolveRealPath.mockImplementation(async (p: string) => {
      const norm = path.resolve(p);
      if (norm === poisonedPluginDir) return escapedTarget;
      if (norm.startsWith(poisonedPluginDir + path.sep)) {
        return path.join(escapedTarget, norm.slice(poisonedPluginDir.length + 1));
      }
      return norm;
    });

    try {
      const prep = await activateIsolatedPlugin(fakeWebContents as never, { pluginId: 'sym-plugin' }, broker);
      expect(mkdirSpy).not.toHaveBeenCalled();
      deactivateIsolatedPlugin(prep.activationId);
    } finally {
      mkdirSpy.mockRestore();
      mockResolveRealPath.mockImplementation(async (p: string) => path.resolve(p));
    }
  });
});

describe('PluginIsolationBudget & PluginIsolationWatchdog (#4939 step 4)', () => {
  it('enforces process separation, memory, and sliding-window CPU budgets', () => {
    const budget = new PluginIsolationBudget({
      memoryKiB: 100_000,
      cpuSeconds: 5,
      cpuWindowMs: 10_000,
    });

    expect(budget.sample({ pid: 100, ownerPid: 100, cpuSeconds: 1, memoryKiB: 10_000, now: 1_000 })).toBe(
      'process_isolation_lost',
    );
    expect(budget.sample({ pid: 200, ownerPid: 100, cpuSeconds: 1, memoryKiB: 150_000, now: 1_000 })).toBe(
      'memory_budget_exceeded',
    );
    expect(budget.sample({ pid: 200, ownerPid: 100, cpuSeconds: 1, memoryKiB: 50_000, now: 1_000 })).toBeUndefined();
    expect(budget.sample({ pid: 200, ownerPid: 100, cpuSeconds: 4, memoryKiB: 50_000, now: 2_000 })).toBeUndefined();
    // +3s more CPU in same window -> 6s total > 5s limit
    expect(budget.sample({ pid: 200, ownerPid: 100, cpuSeconds: 7, memoryKiB: 50_000, now: 3_000 })).toBe(
      'cpu_budget_exceeded',
    );
  });

  it('retires hung plugins after hangMs and retires the largest consumer when combined memory exceeds totalMemoryKiB', () => {
    let now = 1_000;
    const retired: Array<{ activationId: string; pluginId: string; reason: string }> = [];

    let metrics: Array<{ pid: number; cpu: { cumulativeCPUUsage: number }; memory: { workingSetSize: number } }> = [
      { pid: 201, cpu: { cumulativeCPUUsage: 0.5 }, memory: { workingSetSize: 60_000 } },
      { pid: 202, cpu: { cumulativeCPUUsage: 0.5 }, memory: { workingSetSize: 90_000 } },
    ];

    const hungFrame = {
      origin: 'clubhouse-plugin-sandbox://p-hung',
      osProcessId: 201,
      executeJavaScript: vi.fn(() => new Promise(() => {})), // never resolves
    };
    const bigFrame = {
      origin: 'clubhouse-plugin-sandbox://p-big',
      osProcessId: 202,
      executeJavaScript: vi.fn(async () => undefined),
    };

    const owner = {
      isDestroyed: () => false,
      getOSProcessId: () => 100,
      mainFrame: {
        osProcessId: 100,
        framesInSubtree: [hungFrame, bigFrame],
      },
    };

    const watchdog = new PluginIsolationWatchdog({
      limits: {
        memoryKiB: 100_000,
        totalMemoryKiB: 140_000,
        cpuSeconds: 10,
        cpuWindowMs: 60_000,
        hangMs: 5_000,
        sampleMs: 500,
      },
      getAppMetrics: () => metrics as never,
      now: () => now,
      setIntervalFn: vi.fn(() => 1 as unknown as ReturnType<typeof setInterval>) as unknown as typeof setInterval,
      clearIntervalFn: vi.fn() as unknown as typeof clearInterval,
    });

    watchdog.track({
      activationId: 'a-hung',
      pluginId: 'hung-plugin',
      origin: hungFrame.origin,
      owner,
      onRetire: (activationId, pluginId, reason) => retired.push({ activationId, pluginId, reason }),
    });
    watchdog.track({
      activationId: 'a-big',
      pluginId: 'big-plugin',
      origin: bigFrame.origin,
      owner,
      onRetire: (activationId, pluginId, reason) => retired.push({ activationId, pluginId, reason }),
    });

    // Tick 1: combined memory 60k + 90k = 150k > 140k -> retires largest (big-plugin)
    watchdog.tick();
    expect(retired).toEqual([
      { activationId: 'a-big', pluginId: 'big-plugin', reason: 'total_memory_budget_exceeded' },
    ]);

    // Advance past hangMs: hung-plugin's liveness probe never resolved -> retires with hang_timeout
    metrics = [{ pid: 201, cpu: { cumulativeCPUUsage: 0.5 }, memory: { workingSetSize: 60_000 } }];
    now += 5_500;
    watchdog.tick();
    expect(retired).toContainEqual({
      activationId: 'a-hung',
      pluginId: 'hung-plugin',
      reason: 'hang_timeout',
    });
    expect(watchdog.getTrackedCount()).toBe(0);
    expect(watchdog.isRunning()).toBe(false);
  });
});
