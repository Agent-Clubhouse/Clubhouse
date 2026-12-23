/**
 * Unit tests for isolated plugin loading via `plugin-loader.ts` + `PluginFrameHost` (#4939 step 4).
 *
 * Verifies:
 * - With the gate OFF (default), plugin loading, pending-approval, and enable/disable
 *   behave byte-for-byte identically (zero isolated IPC calls, uses dynamicImportModule).
 * - With the gate ON:
 *   - Built-ins and pack plugins still stay on their in-realm / synthetic paths.
 *   - Community plugins mount a sandboxed iframe, relay the port once with exact targetOrigin,
 *     and activate cleanly.
 *   - Activation timeout (`PLUGIN_ACTIVATE_TIMEOUT_MS`) and exponential backoff retry
 *     behave identically in isolated mode and tear down the failed frame.
 *   - Deactivation and hot-reload tear down the old frame and re-activate in a fresh frame.
 *   - Pending-approval state mirrors to main's `setPendingApproval`.
 *   - Main-side watchdog retirement removes the iframe and marks the plugin errored.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { PluginManifest } from '../../../shared/plugin-types';
import { PLUGIN_ISOLATED_PORT_CHANNEL } from '../../../shared/plugin-protocol-url';
import type { IsolatedPluginRetiredEvent } from '../../../shared/plugin-isolation-runtime-types';

const retiredCallbacks = new Set<(event: IsolatedPluginRetiredEvent) => void>();

const mockPlugin = {
  isolationEnabled: false,
  startupMarkerWrite: vi.fn(),
  startupMarkerClear: vi.fn(),
  isSafeModeActive: vi.fn(async () => false),
  discoverCommunity: vi.fn(async () => []),
  storageRead: vi.fn(async () => undefined),
  storageWrite: vi.fn(async () => {}),
  storageDelete: vi.fn(async () => {}),
  storageList: vi.fn(async () => []),
  refreshManifestFromDisk: vi.fn(async () => null),
  mkdir: vi.fn(async () => {}),
  isolatedActivate: vi.fn(),
  isolatedDeactivate: vi.fn(async () => true),
  onIsolatedRetired: vi.fn((cb: (event: IsolatedPluginRetiredEvent) => void) => {
    retiredCallbacks.add(cb);
    return () => { retiredCallbacks.delete(cb); };
  }),
  setPendingApproval: vi.fn(async () => 0),
};

vi.mock('../dynamic-import', () => ({
  dynamicImportModule: vi.fn(),
}));
vi.mock('../renderer-logger', () => ({ rendererLog: vi.fn() }));
vi.mock('../builtin', () => ({
  getBuiltinPlugins: vi.fn(() => []),
  getDefaultEnabledIds: vi.fn(() => new Set<string>()),
}));

import { dynamicImportModule } from '../dynamic-import';
import { usePluginStore } from '../plugin-store';
import {
  activatePlugin,
  deactivatePlugin,
  getActiveContext,
  hotReloadPlugin,
  approvePluginPermissions,
  rejectPluginPermissions,
  retryPluginActivation,
  PLUGIN_ACTIVATE_TIMEOUT_MS,
  ACTIVATION_RETRY_BASE_MS,
  _resetActiveContexts,
} from '../plugin-loader';
import {
  PLUGIN_ISOLATION_ENABLED_BY_DEFAULT,
  isPluginIsolationEnabled,
  _setPluginIsolationEnabledForTests,
} from './gate';
import { pluginFrameHost } from './frame-host';
import { pluginHotkeyRegistry } from '../plugin-hotkeys';

function makeCommunityManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: 'community-demo',
    name: 'Community Demo',
    version: '1.0.0',
    engine: { api: 0.9 },
    scope: 'app',
    main: './dist/main.js',
    permissions: [],
    ...overrides,
  };
}

/** Turns a plugin on in the app, and in these projects. */
function switchOn(id: string, ...projectIds: string[]): void {
  const store = usePluginStore.getState();
  store.enableApp(id);
  for (const projectId of projectIds) store.enableForProject(projectId, id);
}

/**
 * Simulate the iframe side of the one-shot port relay & frame lifecycle in jsdom.
 */
function simulateIsolatedFrameHandshake(options: {
  activationId: string;
  origin: string;
  outcome: 'ok' | 'hang' | { error: string; phase: 'module' | 'activate' };
  onBootstrap?: (msg: unknown, targetOrigin: string, transfer: unknown[]) => void;
}) {
  const fakePort = { close: vi.fn(), postMessage: vi.fn(), start: vi.fn() } as unknown as MessagePort;

  const observer = new MutationObserver(() => {
    const iframe = document.querySelector<HTMLIFrameElement>(
      `iframe[data-activation-id="${options.activationId}"]`,
    );
    if (!iframe) return;
    observer.disconnect();

    const framePostMessage = vi.fn((msg: { type: string; activationId: string }, targetOrigin: string, transfer?: unknown[]) => {
      if (msg.type === 'clubhouse-isolated:bootstrap') {
        options.onBootstrap?.(msg, targetOrigin, transfer ?? []);
        if (options.outcome === 'ok') {
          queueMicrotask(() => {
            window.dispatchEvent(new MessageEvent('message', {
              source: fakeContentWindow as unknown as Window,
              origin: options.origin,
              data: { type: 'clubhouse-isolated:activate-ok', activationId: options.activationId },
            }));
          });
        } else if (options.outcome !== 'hang') {
          const err = options.outcome;
          queueMicrotask(() => {
            window.dispatchEvent(new MessageEvent('message', {
              source: fakeContentWindow as unknown as Window,
              origin: options.origin,
              data: {
                type: 'clubhouse-isolated:activate-error',
                activationId: options.activationId,
                phase: err.phase,
                message: err.error,
              },
            }));
          });
        }
      } else if (msg.type === 'clubhouse-isolated:deactivate') {
        queueMicrotask(() => {
          window.dispatchEvent(new MessageEvent('message', {
            source: fakeContentWindow as unknown as Window,
            origin: options.origin,
            data: { type: 'clubhouse-isolated:deactivate-done', activationId: options.activationId },
          }));
        });
      }
    });

    const fakeContentWindow = { postMessage: framePostMessage };
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      get: () => fakeContentWindow,
    });

    // Deliver the relayed port from preload (source === window) and frame-ready from the iframe.
    queueMicrotask(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: window,
        data: {
          type: PLUGIN_ISOLATED_PORT_CHANNEL,
          payload: { activationId: options.activationId, pluginId: iframe.dataset.pluginId },
        },
        ports: [fakePort],
      }));
      window.dispatchEvent(new MessageEvent('message', {
        source: fakeContentWindow as unknown as Window,
        origin: options.origin,
        data: { type: 'clubhouse-isolated:frame-ready' },
      }));
    });
  });

  observer.observe(document.body, { childList: true, subtree: true });
  return {
    fakePort,
    cleanup: () => observer.disconnect(),
  };
}

describe('plugin-loader isolated runtime branch (#4939 step 4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    retiredCallbacks.clear();
    _setPluginIsolationEnabledForTests(null);
    mockPlugin.isolationEnabled = false;
    (window as unknown as { clubhouse: unknown }).clubhouse = {
      plugin: mockPlugin,
      file: { mkdir: vi.fn(async () => {}) },
      app: { getExperimentalSettings: vi.fn(async () => ({})) },
    };
    _resetActiveContexts();
    usePluginStore.setState({
      plugins: {},
      modules: {},
      appEnabled: [],
      projectEnabled: {},
      pluginSettings: {},
      safeModeActive: false,
      externalPluginsEnabled: true,
    });
  });

  afterEach(() => {
    _setPluginIsolationEnabledForTests(null);
    _resetActiveContexts();
    vi.useRealTimers();
  });

  it('is dormant by default and preserves the in-realm loader path byte-for-byte when gate is off', async () => {
    expect(PLUGIN_ISOLATION_ENABLED_BY_DEFAULT).toBe(false);
    expect(isPluginIsolationEnabled()).toBe(false);

    const manifest = makeCommunityManifest();
    usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/community-demo', 'registered');
    const activateSpy = vi.fn();
    vi.mocked(dynamicImportModule).mockResolvedValue({ activate: activateSpy });

    switchOn('community-demo');
    await activatePlugin('community-demo');

    expect(dynamicImportModule).toHaveBeenCalledTimes(1);
    expect(activateSpy).toHaveBeenCalledTimes(1);
    expect(mockPlugin.isolatedActivate).not.toHaveBeenCalled();
    expect(mockPlugin.setPendingApproval).not.toHaveBeenCalled();
    expect(document.querySelector('iframe')).toBeNull();
    expect(usePluginStore.getState().plugins['community-demo'].status).toBe('activated');
  });

  it('keeps built-in and pack plugins off the isolated path even when gate is on', async () => {
    _setPluginIsolationEnabledForTests(true);

    const builtinManifest = makeCommunityManifest({ id: 'builtin-demo' });
    const builtinActivate = vi.fn();
    usePluginStore.getState().registerPlugin(builtinManifest, 'builtin', '', 'registered');
    usePluginStore.getState().setPluginModule('builtin-demo', { activate: builtinActivate });

    const packManifest = makeCommunityManifest({ id: 'pack-demo', kind: 'pack' });
    usePluginStore.getState().registerPlugin(packManifest, 'community', '/plugins/pack-demo', 'registered');

    switchOn('builtin-demo');
    await activatePlugin('builtin-demo');
    switchOn('pack-demo');
    await activatePlugin('pack-demo');

    expect(builtinActivate).toHaveBeenCalledTimes(1);
    expect(mockPlugin.isolatedActivate).not.toHaveBeenCalled();
    expect(usePluginStore.getState().plugins['builtin-demo'].status).toBe('activated');
    expect(usePluginStore.getState().plugins['pack-demo'].status).toBe('activated');
  });

  it('activates community plugins in a sandboxed iframe with one-shot exact-origin port transfer when gate is on', async () => {
    _setPluginIsolationEnabledForTests(true);

    const manifest = makeCommunityManifest();
    usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/community-demo', 'registered');

    const origin = 'clubhouse-plugin-sandbox://p-112233445566';
    mockPlugin.isolatedActivate.mockResolvedValue({
      activationId: 'act-ok-1',
      opaqueHost: 'p-112233445566',
      origin,
      runtimeUrl: `${origin}/runtime.html`,
      entryUrl: `${origin}/v100/dist/main.js`,
      dataDir: '/data/community-demo/files',
      workspaceRoot: '/data/community-demo/workspace',
    });

    const bootstrapSpy = vi.fn();
    const sim = simulateIsolatedFrameHandshake({
      activationId: 'act-ok-1',
      origin,
      outcome: 'ok',
      onBootstrap: bootstrapSpy,
    });

    try {
      switchOn('community-demo');
      await activatePlugin('community-demo');

      expect(dynamicImportModule).not.toHaveBeenCalled();
      expect(mockPlugin.isolatedActivate).toHaveBeenCalledWith(expect.objectContaining({
        pluginId: 'community-demo',
      }));
      expect(bootstrapSpy).toHaveBeenCalledTimes(1);
      // Exact targetOrigin (never '*') and single transferred MessagePort
      expect(bootstrapSpy.mock.calls[0][1]).toBe(origin);
      expect(bootstrapSpy.mock.calls[0][2]).toEqual([sim.fakePort]);

      const iframe = document.querySelector<HTMLIFrameElement>('iframe[data-activation-id="act-ok-1"]');
      expect(iframe).not.toBeNull();
      expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
      expect(iframe?.getAttribute('allow')).toBe('');
      expect(usePluginStore.getState().plugins['community-demo'].status).toBe('activated');
      expect(pluginFrameHost.hasActiveFrame('community-demo')).toBe(true);

      // Deactivate tears down the frame and calls main isolatedDeactivate
      await deactivatePlugin('community-demo');
      expect(pluginFrameHost.hasActiveFrame('community-demo')).toBe(false);
      expect(document.querySelector('iframe[data-activation-id="act-ok-1"]')).toBeNull();
      expect(mockPlugin.isolatedDeactivate).toHaveBeenCalledWith({
        activationId: 'act-ok-1',
        pluginId: 'community-demo',
      });
      expect(usePluginStore.getState().plugins['community-demo'].status).toBe('deactivated');
    } finally {
      sim.cleanup();
    }
  });

  it('enforces PLUGIN_ACTIVATE_TIMEOUT_MS and exponential-backoff retry in isolated mode', async () => {
    vi.useFakeTimers();
    _setPluginIsolationEnabledForTests(true);

    const manifest = makeCommunityManifest({ id: 'slow-isolated' });
    usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/slow-isolated', 'registered');

    let seq = 0;
    mockPlugin.isolatedActivate.mockImplementation(async () => {
      seq += 1;
      const host = `p-slow0000000${seq}`;
      const origin = `clubhouse-plugin-sandbox://${host}`;
      return {
        activationId: `act-slow-${seq}`,
        opaqueHost: host,
        origin,
        runtimeUrl: `${origin}/runtime.html`,
        entryUrl: `${origin}/v${seq}/dist/main.js`,
        dataDir: '/data/slow-isolated/files',
        workspaceRoot: '/data/slow-isolated/workspace',
      };
    });

    // Attempt 1 hangs forever -> should hit PLUGIN_ACTIVATE_TIMEOUT_MS and clean up
    const sim1 = simulateIsolatedFrameHandshake({
      activationId: 'act-slow-1',
      origin: 'clubhouse-plugin-sandbox://p-slow00000001',
      outcome: 'hang',
    });

    switchOn('slow-isolated');
    const attempt1 = activatePlugin('slow-isolated');
    await vi.advanceTimersByTimeAsync(PLUGIN_ACTIVATE_TIMEOUT_MS + 50);
    await attempt1;
    sim1.cleanup();

    expect(usePluginStore.getState().plugins['slow-isolated'].status).toBe('errored');
    expect(usePluginStore.getState().plugins['slow-isolated'].error).toContain('timed out');
    expect(document.querySelector('iframe[data-activation-id="act-slow-1"]')).toBeNull();
    expect(mockPlugin.isolatedDeactivate).toHaveBeenCalledWith({
      activationId: 'act-slow-1',
      pluginId: 'slow-isolated',
    });

    // Backoff retry fires after ACTIVATION_RETRY_BASE_MS and succeeds on attempt 2
    const sim2 = simulateIsolatedFrameHandshake({
      activationId: 'act-slow-2',
      origin: 'clubhouse-plugin-sandbox://p-slow00000002',
      outcome: 'ok',
    });
    await vi.advanceTimersByTimeAsync(ACTIVATION_RETRY_BASE_MS + 50);
    sim2.cleanup();

    expect(usePluginStore.getState().plugins['slow-isolated'].status).toBe('activated');
    expect(pluginFrameHost.hasActiveFrame('slow-isolated')).toBe(true);
  });

  it('supports manual retryPluginActivation after an isolated module error', async () => {
    _setPluginIsolationEnabledForTests(true);

    const manifest = makeCommunityManifest({ id: 'retry-isolated' });
    usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/retry-isolated', 'registered');

    let seq = 0;
    mockPlugin.isolatedActivate.mockImplementation(async () => {
      seq += 1;
      const host = `p-retry000000${seq}`;
      const origin = `clubhouse-plugin-sandbox://${host}`;
      return {
        activationId: `act-retry-${seq}`,
        opaqueHost: host,
        origin,
        runtimeUrl: `${origin}/runtime.html`,
        entryUrl: `${origin}/v${seq}/dist/main.js`,
        dataDir: '/data/retry-isolated/files',
        workspaceRoot: '/data/retry-isolated/workspace',
      };
    });

    const sim1 = simulateIsolatedFrameHandshake({
      activationId: 'act-retry-1',
      origin: 'clubhouse-plugin-sandbox://p-retry0000001',
      outcome: { phase: 'module', error: 'missing sibling' },
    });
    switchOn('retry-isolated');
    await activatePlugin('retry-isolated');
    sim1.cleanup();

    expect(usePluginStore.getState().plugins['retry-isolated'].status).toBe('errored');
    expect(usePluginStore.getState().plugins['retry-isolated'].error).toContain('module-graph resolution');

    const sim2 = simulateIsolatedFrameHandshake({
      activationId: 'act-retry-2',
      origin: 'clubhouse-plugin-sandbox://p-retry0000002',
      outcome: 'ok',
    });
    expect(retryPluginActivation('retry-isolated')).toBe(true);
    await vi.waitFor(() => {
      expect(usePluginStore.getState().plugins['retry-isolated'].status).toBe('activated');
    });
    sim2.cleanup();
  });

  it('tears down frame, cleans activeContexts/subscriptions, bumps contextRevision, and allows retryPluginActivation after watchdog retirement', async () => {
    _setPluginIsolationEnabledForTests(true);

    const manifest = makeCommunityManifest({ id: 'busy-plugin' });
    usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/busy-plugin', 'registered');
    let seq = 0;
    mockPlugin.isolatedActivate.mockImplementation(async () => {
      seq += 1;
      const host = `p-busy0000000${seq}`;
      const origin = `clubhouse-plugin-sandbox://${host}`;
      return {
        activationId: `act-busy-${seq}`,
        opaqueHost: host,
        origin,
        runtimeUrl: `${origin}/runtime.html`,
        entryUrl: `${origin}/v${seq}/dist/main.js`,
        dataDir: '/data/busy-plugin/files',
        workspaceRoot: '/data/busy-plugin/workspace',
      };
    });

    const sim1 = simulateIsolatedFrameHandshake({
      activationId: 'act-busy-1',
      origin: 'clubhouse-plugin-sandbox://p-busy00000001',
      outcome: 'ok',
    });
    switchOn('busy-plugin');
    await activatePlugin('busy-plugin');
    sim1.cleanup();

    const activeCtx = getActiveContext('busy-plugin');
    expect(activeCtx).toBeDefined();
    const disposedOrder: string[] = [];
    activeCtx!.subscriptions.push({ dispose: () => disposedOrder.push('sub-1') });
    activeCtx!.subscriptions.push({ dispose: () => disposedOrder.push('sub-2') });
    const revBeforeRetire = usePluginStore.getState().contextRevision;
    // A manifest default hotkey (registered by the loader after activate) pointing at the frame.
    pluginHotkeyRegistry.register('busy-plugin', 'busy-cmd', 'Busy', () => {}, 'Meta+Shift+5');
    expect(pluginHotkeyRegistry.getByPlugin('busy-plugin')).toHaveLength(1);

    expect(pluginFrameHost.hasActiveFrame('busy-plugin')).toBe(true);
    for (const cb of retiredCallbacks) {
      cb({
        activationId: 'act-busy-1',
        pluginId: 'busy-plugin',
        reason: 'hang_timeout',
        message: 'Isolated plugin stopped responding and was retired.',
      });
    }

    expect(pluginFrameHost.hasActiveFrame('busy-plugin')).toBe(false);
    expect(document.querySelector('iframe[data-activation-id="act-busy-1"]')).toBeNull();
    expect(getActiveContext('busy-plugin')).toBeUndefined();
    expect(disposedOrder).toEqual(['sub-2', 'sub-1']);
    // Retirement drops the plugin's hotkeys, as deactivation does.
    expect(pluginHotkeyRegistry.getByPlugin('busy-plugin')).toEqual([]);
    expect(usePluginStore.getState().contextRevision).toBe(revBeforeRetire + 1);
    expect(usePluginStore.getState().plugins['busy-plugin'].status).toBe('errored');
    expect(usePluginStore.getState().plugins['busy-plugin'].error).toBe(
      'Isolated plugin stopped responding and was retired.',
    );

    // Manual retry succeeds cleanly because activeContexts was cleaned up on retirement
    const sim2 = simulateIsolatedFrameHandshake({
      activationId: 'act-busy-2',
      origin: 'clubhouse-plugin-sandbox://p-busy00000002',
      outcome: 'ok',
    });
    expect(retryPluginActivation('busy-plugin')).toBe(true);
    await vi.waitFor(() => {
      expect(usePluginStore.getState().plugins['busy-plugin'].status).toBe('activated');
    });
    sim2.cleanup();
    expect(getActiveContext('busy-plugin')).toBeDefined();
    expect(pluginFrameHost.hasActiveFrame('busy-plugin')).toBe(true);
  });

  it('mirrors pending-approval on escalation and approve, but keeps broker blocked on reject when gate is on', async () => {
    _setPluginIsolationEnabledForTests(true);

    const manifest = makeCommunityManifest({ id: 'escalate-plugin', permissions: [] });
    usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/escalate-plugin', 'registered');
    usePluginStore.getState().enableApp('escalate-plugin');

    const updatedManifest = makeCommunityManifest({
      id: 'escalate-plugin',
      version: '2.0.0',
      permissions: ['process'],
      allowedCommands: ['echo'],
      contributes: { help: {} },
    });
    mockPlugin.discoverCommunity.mockResolvedValue([
      { manifest: updatedManifest, pluginPath: '/plugins/escalate-plugin', fromMarketplace: false },
    ]);

    await hotReloadPlugin('escalate-plugin');
    expect(usePluginStore.getState().plugins['escalate-plugin'].status).toBe('pending-approval');
    expect(mockPlugin.setPendingApproval).toHaveBeenCalledWith('escalate-plugin', true);

    // Rejecting permissions must NOT clear the pending block in PluginBroker
    mockPlugin.setPendingApproval.mockClear();
    rejectPluginPermissions('escalate-plugin');
    expect(usePluginStore.getState().plugins['escalate-plugin'].status).toBe('disabled');
    expect(mockPlugin.setPendingApproval).not.toHaveBeenCalled();

    // Re-enter pending-approval and approve (human approval clears the block)
    usePluginStore.getState().registerPlugin(updatedManifest, 'community', '/plugins/escalate-plugin', 'pending-approval');
    usePluginStore.getState().setPendingPermissions('escalate-plugin', ['process']);
    const origin = 'clubhouse-plugin-sandbox://p-appr00000001';
    mockPlugin.isolatedActivate.mockResolvedValue({
      activationId: 'act-appr-1',
      opaqueHost: 'p-appr00000001',
      origin,
      runtimeUrl: `${origin}/runtime.html`,
      entryUrl: `${origin}/v1/dist/main.js`,
      dataDir: '/data/escalate-plugin/files',
      workspaceRoot: '/data/escalate-plugin/workspace',
    });
    const sim = simulateIsolatedFrameHandshake({ activationId: 'act-appr-1', origin, outcome: 'ok' });
    mockPlugin.setPendingApproval.mockClear();
    await approvePluginPermissions('escalate-plugin');
    sim.cleanup();

    expect(mockPlugin.setPendingApproval).toHaveBeenCalledWith('escalate-plugin', false);
    expect(usePluginStore.getState().plugins['escalate-plugin'].status).toBe('activated');
  });

  it('makes ZERO setPendingApproval calls across storage escalation, reject, and approve when gate is off', async () => {
    expect(isPluginIsolationEnabled()).toBe(false);

    const manifest = makeCommunityManifest({ id: 'storage-escalate', permissions: [] });
    usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/storage-escalate', 'registered');
    usePluginStore.getState().enableApp('storage-escalate');

    // Escalate with 'storage' (elevated under #4983)
    const updatedManifest = makeCommunityManifest({
      id: 'storage-escalate',
      version: '2.0.0',
      permissions: ['storage'],
      contributes: { help: {} },
    });
    mockPlugin.discoverCommunity.mockResolvedValue([
      { manifest: updatedManifest, pluginPath: '/plugins/storage-escalate', fromMarketplace: false },
    ]);

    await hotReloadPlugin('storage-escalate');
    expect(usePluginStore.getState().plugins['storage-escalate'].status).toBe('pending-approval');
    expect(usePluginStore.getState().plugins['storage-escalate'].pendingPermissions).toEqual(['storage']);

    rejectPluginPermissions('storage-escalate');
    expect(usePluginStore.getState().plugins['storage-escalate'].status).toBe('disabled');

    // Re-enter pending-approval and approve in-realm
    usePluginStore.getState().registerPlugin(updatedManifest, 'community', '/plugins/storage-escalate', 'pending-approval');
    usePluginStore.getState().setPendingPermissions('storage-escalate', ['storage']);
    vi.mocked(dynamicImportModule).mockResolvedValue({ activate: vi.fn() });
    await approvePluginPermissions('storage-escalate');

    expect(usePluginStore.getState().plugins['storage-escalate'].status).toBe('activated');
    expect(dynamicImportModule).toHaveBeenCalledTimes(1);
    expect(mockPlugin.setPendingApproval).not.toHaveBeenCalled();
    expect(mockPlugin.isolatedActivate).not.toHaveBeenCalled();
  });
});
