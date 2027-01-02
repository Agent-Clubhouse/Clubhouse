vi.mock('../services/project-links-network', () => ({ startProjectLinksNetwork: vi.fn(() => () => {}) }));
vi.mock('../services/linked-project-state-network', () => ({ startLinkedProjectStateNetwork: vi.fn(() => () => {}) }));
vi.mock('../services/dispatcher-federation-network', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/dispatcher-federation-network')>(),
  startFederationControllerNetwork: vi.fn(() => () => {}),
}));
/**
 * Integration tests for registerAllHandlers().
 *
 * Lets the real handler registration functions run, verifies startup ordering
 * and lifecycle wiring, and confirms that representative IPC handlers and every
 * preload-invoked channel are registered and respond correctly.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

// ── Electron mock ──────────────────────────────────────────────────────
// Captures handlers registered via ipcMain.handle / ipcMain.on / ipcMain.once
// so we can invoke them directly and check guard coverage in tests.
const handleHandlers = new Map<string, (...args: any[]) => any>();
const onHandlers = new Map<string, (...args: any[]) => any>();
const onceHandlers = new Map<string, (...args: unknown[]) => unknown>();
const preloadInvoked = new Set<string>();
const preloadSent = new Set<string>();
// Every registration ever made in this file, never cleared: some handler
// modules register once per process (a module-level guard), so a map that
// is cleared between tests would miss them.
const everHandled = new Set<string>();
const everOn = new Set<string>();
const everOnce = new Set<string>();
const everHandledHandlers = new Map<string, (...args: any[]) => any>();
const everOnHandlers = new Map<string, (...args: any[]) => any>();
const everOnceHandlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: {
    getVersion: vi.fn(() => '2.5.0'),
    getPath: vi.fn(() => '/tmp/test-app'),
    dock: { setBadge: vi.fn() },
    setBadgeCount: vi.fn(),
  },
  BrowserWindow: {
    getFocusedWindow: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
    fromWebContents: vi.fn(() => ({ isDestroyed: () => false })),
  },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: any) => {
      handleHandlers.set(channel, handler);
      everHandled.add(channel);
      everHandledHandlers.set(channel, handler);
    }),
    on: vi.fn(((channel: string, handler: any) => {
      onHandlers.set(channel, handler);
      everOn.add(channel);
      everOnHandlers.set(channel, handler);
    }) as any),
    removeHandler: vi.fn((channel: string) => { handleHandlers.delete(channel); }),
    once: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      onceHandlers.set(channel, handler);
      everOnce.add(channel);
      everOnceHandlers.set(channel, handler);
    }),
    removeListener: vi.fn(),
    emit: vi.fn(),
  },
  shell: { openExternal: vi.fn(async () => {}) },
  // The preload half, for the composition test below: the real preload API
  // is imported and walked, and every channel it invokes or sends is recorded.
  ipcRenderer: {
    invoke: vi.fn((channel: string) => { preloadInvoked.add(channel); return Promise.resolve(undefined); }),
    send: vi.fn((channel: string) => { preloadSent.add(channel); }),
    sendSync: vi.fn((channel: string) => { preloadSent.add(channel); return undefined; }),
    on: vi.fn(),
    once: vi.fn(),
    removeListener: vi.fn(),
    removeAllListeners: vi.fn(),
  },
  contextBridge: { exposeInMainWorld: vi.fn() },
  webUtils: { getPathForFile: vi.fn(() => '') },
}));

// ── child_process ──────────────────────────────────────────────────────
// This composition suite stubs both the process and its environment; real
// Windows resolution/argv round trips live in process-handlers.windows.test.ts.
vi.mock('../util/process-launch', () => ({
  resolveProcessLaunch: vi.fn((binary: string, args: string[]) => ({ binary, args })),
}));

vi.mock('child_process', () => ({
  execSync: vi.fn(() => '0'),
  execFile: vi.fn(),
}));

// ── fs (needed by project-handlers, agent-handlers) ───────────────────
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(() => Buffer.from('')),
    readdirSync: vi.fn(() => []),
    rmSync: vi.fn(),
  };
});

// ── Orchestrator / index.ts orchestration deps ─────────────────────────
vi.mock('../orchestrators', () => ({
  registerBuiltinProviders: vi.fn(),
  getAllProviders: vi.fn(() => []),
  getProvider: vi.fn(() => ({
  })),
}));

vi.mock('../services/hook-server', () => ({
  portEnv: vi.fn(() => ({ CLUBHOUSE_HOOK_PORT: '9999' })),
  start: vi.fn(async () => {}),
}));

vi.mock('../util/ipc-broadcast-policies', () => ({
  registerDefaultBroadcastPolicies: vi.fn(),
}));

vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {},
  broadcastToAllWindows: vi.fn(),
}));

// ── Service mocks (app-handlers deps) ──────────────────────────────────
vi.mock('../services/notification-service', () => ({
  getSettings: vi.fn(() => ({ enabled: true, sound: false })),
  saveSettings: vi.fn(),
  sendNotification: vi.fn(),
  closeNotification: vi.fn(),
}));

vi.mock('../services/theme-service', () => ({
  getSettings: vi.fn(() => ({ themeId: 'catppuccin-mocha' })),
  saveSettings: vi.fn(),
}));

vi.mock('../services/orchestrator-settings', () => ({
  autoDetectDefaults: vi.fn(async () => {}),
  getSettings: vi.fn(() => ({ enabled: ['claude-code'] })),
  saveSettings: vi.fn(),
  setAntigravityPreviewOptOut: vi.fn(),
}));

vi.mock('../services/headless-settings', () => ({
  getSettings: vi.fn(() => ({ enabled: false })),
  saveSettings: vi.fn(),
}));

vi.mock('../services/badge-settings', () => ({
  getSettings: vi.fn(() => ({ showBadge: true })),
  saveSettings: vi.fn(),
}));

vi.mock('../services/auto-update-service', () => ({
  getSettings: vi.fn(() => ({ autoUpdate: true })),
  saveSettings: vi.fn(),
  startPeriodicChecks: vi.fn(),
  stopPeriodicChecks: vi.fn(),
  checkForUpdates: vi.fn(async () => null),
  getStatus: vi.fn(() => ({ state: 'idle' })),
  onStatusChanged: () => () => {},
  getSelfUpdateUnsupportedReason: () => 'This is a development build.',
  getReadyUpdateProblem: () => null,
  applyUpdate: vi.fn(async () => {}),
  getPendingReleaseNotes: vi.fn(() => null),
  clearPendingReleaseNotes: vi.fn(),
  getVersionHistory: vi.fn(() => []),
}));

vi.mock('../services/sound-service', () => ({
  getSettings: vi.fn(() => ({ packId: 'default', enabled: true })),
  saveSettings: vi.fn(),
}));

vi.mock('../services/session-settings', () => ({
  getSettings: vi.fn(() => ({ maxSessions: 10 })),
  saveSettings: vi.fn(),
}));

vi.mock('../services/log-service', () => ({
  init: vi.fn(),
  appLog: vi.fn(),
}));

vi.mock('../services/log-settings', () => ({
  getSettings: vi.fn(() => ({ enabled: true, namespaces: {} })),
  saveSettings: vi.fn(),
}));

vi.mock('../services/agent-system', () => ({
  resolveOrchestrator: vi.fn(async () => ({})),
  getRunningAgentIds: vi.fn(), checkAvailability: vi.fn(), listSessions: vi.fn(),
}));

vi.mock('../services/annex-server', () => ({
  broadcastThemeChanged: vi.fn(),
  start: vi.fn(async () => {}),
  stop: vi.fn(),
  getStatus: vi.fn(() => ({ running: false })),
  // The ports Annex is bound to now, as the real server reports them (#3608).
  liveListenerPorts: vi.fn(() => ({ mainPort: 7443, pairingPort: 7444 })),
}));

// ── Service mocks (project-handlers deps) ──────────────────────────────
vi.mock('../services/project-store', () => ({
  list: vi.fn(() => [
    { id: 'p1', name: 'ProjectA', path: '/projects/a' },
    { id: 'p2', name: 'ProjectB', path: '/projects/b' },
  ]),
  add: vi.fn((dirPath: string) => ({ id: 'p3', name: 'New', path: dirPath })),
  addProject: vi.fn((dirPath: string) => ({ project: { id: 'p3', name: 'New', path: dirPath }, created: true })),
  reserveRepositoryImport: vi.fn(async () => {}),
  remove: vi.fn(),
  update: vi.fn(),
  reorder: vi.fn(),
  readIconData: vi.fn(),
  saveCroppedIcon: vi.fn(),
  onProjectsChanged: vi.fn(() => () => {}),
}));

vi.mock('../services/agent-config', () => ({
  initializeDurableProjects: vi.fn(async () => {}),
  ensureGitignore: vi.fn(),
  getDurableConfig: vi.fn(() => ({})),
  onDurableCreationEvent: vi.fn(() => () => {}),
  listDurable: vi.fn(async () => []),
  onAgentConfigChanged: vi.fn(() => () => undefined),
  renameDurable: vi.fn(), updateDurable: vi.fn(), readAgentIconData: vi.fn(), removeAgentIcon: vi.fn(), getWorktreeStatus: vi.fn(), getDisposeChecks: vi.fn(), getBackupInfo: vi.fn(),
}));

// ── Service mocks (process-handlers deps) ──────────────────────────────
vi.mock('../util/shell', () => {
  const shell = {
    getShellEnvironment: vi.fn(() => ({ PATH: '/usr/bin' })),
  };
  // #5511: the async reads answer with whatever getShellEnvironment() is mocked to.
  return { ...shell, loadShellEnvironment: vi.fn(async () => shell.getShellEnvironment()), refreshShellEnvironment: vi.fn(async () => shell.getShellEnvironment()) };
});

vi.mock('../services/plugin-manifest-registry', () => ({
  getAllowedCommands: vi.fn(() => []),
  initializeTrustedManifests: vi.fn(),
  refreshManifest: vi.fn(),
  unregisterManifest: vi.fn(),
  getManifest: vi.fn(() => null),
}));

// ── Service mocks (pty-handlers deps) ──────────────────────────────────
vi.mock('../services/pty-manager', () => ({
  spawnShell: vi.fn(() => 'session-1'),
  write: vi.fn(),
  resize: vi.fn(),
  kill: vi.fn(),
  getBuffer: vi.fn(() => ''),
}));

// ── Service mocks (file-handlers deps) ─────────────────────────────────
vi.mock('../services/file-service', () => ({
  readTree: vi.fn(() => []),
  readFile: vi.fn(() => ''),
  readBinary: vi.fn(() => null),
  writeFile: vi.fn(),
  mkdir: vi.fn(),
  deleteItem: vi.fn(),
  rename: vi.fn(),
  copy: vi.fn(),
  stat: vi.fn(() => null),
}));

vi.mock('../services/search-service', () => ({
  search: vi.fn(() => []),
}));

vi.mock('../services/file-watch-service', () => ({
  startWatch: vi.fn(),
  stopWatch: vi.fn(),
  onWatchedFileChange: vi.fn(() => () => {}),
}));

// ── Service mocks (git-handlers deps) ──────────────────────────────────
vi.mock('../services/git-service', () => ({
  getOriginUrl: vi.fn(async () => null),
  info: vi.fn(() => ({})),
  stage: vi.fn(),
  unstage: vi.fn(),
  stageAll: vi.fn(),
  discard: vi.fn(),
  commit: vi.fn(),
  diff: vi.fn(() => ''),
  discardFile: vi.fn(), pushUpstream: vi.fn(), isInsideGitRepo: vi.fn(),
}));

// ── Service mocks (agent-handlers deps) ────────────────────────────────
vi.mock('../services/headless-manager', () => ({
  isHeadlessAgent: vi.fn(() => false),
}));

vi.mock('../orchestrators/shared', () => ({
  buildSummaryInstruction: vi.fn(() => ''),
  readQuickSummary: vi.fn(() => null),
}));

vi.mock('../services/session-reader', () => ({
  normalizeSessionEvents: vi.fn(() => []),
  buildSessionSummary: vi.fn(() => ''),
  paginateEvents: vi.fn(() => ({ events: [], hasMore: false })),
}));

// ── Service mocks (agent-settings-handlers deps) ───────────────────────
vi.mock('../services/agent-settings-service', () => ({
  readSettings: vi.fn(() => ({})),
  writeSettings: vi.fn(),
  readProjectAgentDefaults: vi.fn(() => ({})),
  writeProjectAgentDefaults: vi.fn(),
  getConventions: vi.fn(() => ({})),
  writeSourceSkillContent: vi.fn(),
  deleteSourceSkill: vi.fn(),
  writeSourceAgentTemplateContent: vi.fn(),
  deleteSourceAgentTemplate: vi.fn(),
}));

// ── Service mocks (plugin-handlers deps) ───────────────────────────────
vi.mock('../services/plugin-storage', () => ({
  read: vi.fn(() => null),
  write: vi.fn(),
  deleteKey: vi.fn(),
  list: vi.fn(() => []),
  readFile: vi.fn(() => null),
  writeFile: vi.fn(),
  deleteFile: vi.fn(),
  fileExists: vi.fn(() => false),
  listDir: vi.fn(() => []),
  mkdir: vi.fn(),
  readStartupMarker: vi.fn(() => null),
  writeStartupMarker: vi.fn(),
  clearStartupMarker: vi.fn(),
}));

vi.mock('../services/plugin-discovery', () => ({
  discoverCommunityPlugins: vi.fn(() => []),
  uninstallPlugin: vi.fn(),
  cleanupProjectInjections: vi.fn(),
  listProjectInjections: vi.fn(() => []),
  listOrphanedPluginIds: vi.fn(() => []),
}));

vi.mock('../services/safe-mode', () => ({
  isSafeModeActive: vi.fn(() => false),
}));

// ── Service mocks (annex-handlers deps) ────────────────────────────────
vi.mock('../services/annex-settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/annex-settings')>();
  return {
    ...actual,
    getSettings: vi.fn(() => ({ enabled: false, pin: '1234' })),
    saveSettings: vi.fn(),
    regeneratePin: vi.fn(() => '5678'),
    networkEnabled: vi.fn(() => false),
  };
});

// ── Service mocks (marketplace-handlers deps) ──────────────────────────
vi.mock('../services/marketplace-service', () => ({
  fetchRegistry: vi.fn(async () => []),
  installPlugin: vi.fn(async () => ({})),
}));

vi.mock('../services/plugin-update-service', () => ({
  checkForUpdates: vi.fn(async () => []),
  updatePlugin: vi.fn(async () => ({})),
}));

vi.mock('../services/custom-marketplace-service', () => ({
  list: vi.fn(() => []),
  add: vi.fn(),
  remove: vi.fn(),
  toggle: vi.fn(),
  addCustomMarketplace: vi.fn(), removeCustomMarketplace: vi.fn(), toggleCustomMarketplace: vi.fn(),
}));

// ── Window-handlers: mock the theme helpers it imports ──────────────────
vi.mock('../services/theme-service');
vi.mock('../title-bar-colors', () => ({
  getThemeColorsForTitleBar: vi.fn(() => ({ bg: '#000', mantle: '#111', text: '#fff' })),
}));

// ── The bridge starter: real behaviour, watched to check the IPC layer hands its starter in.
vi.mock('../services/mcp-bridge-starter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/mcp-bridge-starter')>();
  return { ...actual, setMcpBridgeStarter: vi.fn(actual.setMcpBridgeStarter) };
});

// ── The bridge's HTTP listen boundary (#4526): the real bridge start runs and reaches ready, but its
// 127.0.0.1:0 listen is answered here instead of binding a socket. Any other listen signature throws, so
// nothing can bind by accident. Attempts and servers are kept in plain state, never cleared, so the
// evidence holds whether the start came from this test's beforeEach or an earlier one.
const bridgeListen = vi.hoisted(() => ({
  attempts: [] as Array<{ port: unknown; host: unknown }>,
  servers: [] as Array<{ listening: boolean }>,
  fakePort: 45526,
}));
vi.mock('http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('http')>();
  const createServer = ((...args: Parameters<typeof actual.createServer>) => {
    const server = actual.createServer(...args);
    bridgeListen.servers.push(server);
    server.listen = ((...listenArgs: unknown[]) => {
      const [port, host, onListening] = listenArgs;
      if (listenArgs.length !== 3 || port !== 0 || host !== '127.0.0.1' || typeof onListening !== 'function') {
        throw new Error(`index.integration.test: unexpected http listen(${listenArgs.map((a) => typeof a === 'function' ? 'fn' : JSON.stringify(a)).join(', ')}); only the bridge's listen(0, '127.0.0.1', cb) is stubbed`);
      }
      bridgeListen.attempts.push({ port, host });
      queueMicrotask(() => onListening());
      return server;
    }) as typeof server.listen;
    server.address = (() => ({ address: '127.0.0.1', family: 'IPv4', port: bridgeListen.fakePort })) as typeof server.address;
    return server;
  }) as typeof actual.createServer;
  return { ...actual, createServer, default: { ...actual, createServer } };
});

// ── Startup retention: keep real getLogDir/retention, spy on startup invocation order (#2313).
vi.mock('../telemetry/local-control', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../telemetry/local-control')>();
  return { ...actual, runStartupRetention: vi.fn(actual.runStartupRetention) };
});

// ── Imports ────────────────────────────────────────────────────────────
import { BrowserWindow, ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { registerAllHandlers } from './index';
import { HOST_SENDER_REFUSED_ERROR, isHostGuardedHandler, withHostListener } from './validation';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';
import { execFile } from 'child_process';
import { registerBuiltinProviders } from '../orchestrators';
import * as hookServer from '../services/hook-server';
import * as logService from '../services/log-service';
import { registerDefaultBroadcastPolicies } from '../util/ipc-broadcast-policies';
import { runStartupRetention } from '../telemetry/local-control';
import * as annexSettings from '../services/annex-settings';
import * as annexServer from '../services/annex-server';
import * as annexClient from '../services/annex-client';
import * as notificationService from '../services/notification-service';
import * as projectStore from '../services/project-store';
import { getAllowedCommands } from '../services/plugin-manifest-registry';
import { setMcpBridgeStarter } from '../services/mcp-bridge-starter';
import { ensureMcpBridgeStarted } from './mcp-binding-handlers';
import * as bridgeServer from '../services/clubhouse-mcp/bridge-server';
import { registerTelemetryRendererHandlers } from './telemetry-renderer-handlers';

// ════════════════════════════════════════════════════════════════════════
// Tests
// ════════════════════════════════════════════════════════════════════════

describe('registerAllHandlers — integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installTestHostEntryUrl();
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
    handleHandlers.clear();
    onHandlers.clear();
    onceHandlers.clear();
    registerAllHandlers();
  });

  it("points the Annex client's own-port check at the server's live listener ports (#3608)", async () => {
    const annexClient = await import('../services/annex-client');
    const annexServer = await import('../services/annex-server');
    const register = vi.spyOn(annexClient, 'setOwnListenerPortsProvider');
    handleHandlers.clear();
    onHandlers.clear();
    onceHandlers.clear();
    registerAllHandlers();
    expect(register).toHaveBeenCalledWith(annexServer.liveListenerPorts);
    expect(annexServer.liveListenerPorts()).toEqual({ mainPort: 7443, pairingPort: 7444 });
    register.mockRestore();
  });

  it('lets a starting agent bring up the MCP bridge (#2610)', () => {
    expect(setMcpBridgeStarter).toHaveBeenCalledWith(ensureMcpBridgeStarted);
  });

  it('starts the real bridge to ready through the intercepted listener, without binding a socket (#4526)', async () => {
    await expect(bridgeServer.waitReady()).resolves.toBe(bridgeListen.fakePort);
    expect(bridgeListen.attempts).toEqual([{ port: 0, host: '127.0.0.1' }]);
    // Ready was reached, yet the real server underneath never listened: no socket was bound.
    expect(bridgeListen.servers.length).toBeGreaterThan(0);
    expect(bridgeListen.servers.map((server) => server.listening)).toEqual(bridgeListen.servers.map(() => false));
  });

  // ── Startup ordering & lifecycle wiring ─────────────────────────────

  it('initializes providers, logging, startup retention (#2313), and broadcast policies before registering IPC handlers', () => {
    const firstHandleOrder = vi.mocked(ipcMain.handle).mock.invocationCallOrder[0];
    expect(firstHandleOrder).toBeGreaterThan(0);

    const providersOrder = vi.mocked(registerBuiltinProviders).mock.invocationCallOrder[0];
    const logInitOrder = vi.mocked(logService.init).mock.invocationCallOrder[0];
    const retentionOrder = vi.mocked(runStartupRetention).mock.invocationCallOrder[0];
    const policiesOrder = vi.mocked(registerDefaultBroadcastPolicies).mock.invocationCallOrder[0];

    expect(providersOrder).toBeLessThan(firstHandleOrder);
    expect(logInitOrder).toBeLessThan(retentionOrder);
    expect(retentionOrder).toBeLessThan(firstHandleOrder);
    expect(policiesOrder).toBeLessThan(firstHandleOrder);
  });

  it('always lists Antigravity CLI: a saved antigravityProvider is ignored since v1.0', () => {
    // Listed is not on: the CLI stays off until the person turns it on in Agents & CLIs.
    expect(registerBuiltinProviders).toHaveBeenCalledWith({ antigravity: true });
  });

  it('starts the hook server after IPC handler registration', () => {
    const handleOrders = vi.mocked(ipcMain.handle).mock.invocationCallOrder;
    const lastHandleOrder = handleOrders[handleOrders.length - 1];
    expect(hookServer.start).toHaveBeenCalledTimes(1);
    expect(vi.mocked(hookServer.start).mock.invocationCallOrder[0]).toBeGreaterThan(lastHandleOrder);
  });

  it('runs maybeStartAnnex and maybeStartAnnexClient after handler registration when enabled', () => {
    const startClientSpy = vi.spyOn(annexClient, 'startClient').mockImplementation(() => {});
    try {
      vi.clearAllMocks();
      handleHandlers.clear();
      onHandlers.clear();
      vi.mocked(annexSettings.getSettings).mockReturnValue({
        enableServer: true,
        enableClient: true,
        deviceName: 'Test',
      } as never);

      registerAllHandlers();

      const handleOrders = vi.mocked(ipcMain.handle).mock.invocationCallOrder;
      const lastHandleOrder = handleOrders[handleOrders.length - 1];
      expect(annexServer.start).toHaveBeenCalledTimes(1);
      expect(vi.mocked(annexServer.start).mock.invocationCallOrder[0]).toBeGreaterThan(lastHandleOrder);
      expect(startClientSpy).toHaveBeenCalledTimes(1);
      expect(startClientSpy.mock.invocationCallOrder[0]).toBeGreaterThan(lastHandleOrder);
    } finally {
      startClientSpy.mockRestore();
      vi.mocked(annexSettings.getSettings).mockReturnValue({ enabled: false, pin: '1234' } as never);
    }
  });

  // ── Smoke: handlers are actually registered ─────────────────────────

  it('registers handlers across multiple modules via ipcMain.handle', () => {
    // Spot-check channels from different handler modules
    expect(handleHandlers.has(IPC.APP.GET_VERSION)).toBe(true);
    expect(handleHandlers.has(IPC.PROJECT.LIST)).toBe(true);
    expect(handleHandlers.has(IPC.PROJECT.IMPORT_LIST)).toBe(true);
    expect(handleHandlers.has(IPC.PROJECT.IMPORT_CANCEL)).toBe(true);
    expect(handleHandlers.has(IPC.PROCESS.EXEC)).toBe(true);
    expect(handleHandlers.has(IPC.GIT.INFO)).toBe(true);
    expect(handleHandlers.has(IPC.FILE.READ)).toBe(true);
  });

  it('registers fire-and-forget handlers via ipcMain.on', () => {
    expect(onHandlers.has(IPC.PTY.WRITE)).toBe(true);
    // The legacy log:write channel is gone (#2313).
    expect(onHandlers.has('log:write')).toBe(false);
  });

  // ── App handlers: actual invocation ─────────────────────────────────

  it('GET_VERSION handler returns the app version', async () => {
    const handler = handleHandlers.get(IPC.APP.GET_VERSION)!;
    const result = await handler(createMockHostEvent());
    expect(result).toBe('2.5.0');
  });

  it('GET_NOTIFICATION_SETTINGS handler delegates to notificationService', async () => {
    const handler = handleHandlers.get(IPC.APP.GET_NOTIFICATION_SETTINGS)!;
    const result = await handler(createMockHostEvent());
    expect(notificationService.getSettings).toHaveBeenCalled();
    expect(result).toEqual({ enabled: true, sound: false });
  });

  it('SAVE_NOTIFICATION_SETTINGS handler passes settings to service', async () => {
    const handler = handleHandlers.get(IPC.APP.SAVE_NOTIFICATION_SETTINGS)!;
    await handler(createMockHostEvent(), { enabled: false, sound: true });
    expect(notificationService.saveSettings).toHaveBeenCalledWith({ enabled: false, sound: true });
  });

  // ── Project handlers: actual invocation ─────────────────────────────

  it('PROJECT.LIST handler returns projects from the store', async () => {
    const handler = handleHandlers.get(IPC.PROJECT.LIST)!;
    const result = await handler(createMockHostEvent());
    expect(projectStore.list).toHaveBeenCalled();
    expect(result).toEqual([
      { id: 'p1', name: 'ProjectA', path: '/projects/a' },
      { id: 'p2', name: 'ProjectB', path: '/projects/b' },
    ]);
  });

  it('PROJECT.ADD handler adds and returns the new project', async () => {
    const handler = handleHandlers.get(IPC.PROJECT.ADD)!;
    const result = await handler(createMockHostEvent(), '/home/user/my-project');
    expect(projectStore.addProject).toHaveBeenCalledWith('/home/user/my-project');
    expect(result).toEqual({ id: 'p3', name: 'New', path: '/home/user/my-project' });
  });

  // ── Process handlers: validation logic ──────────────────────────────

  it('PROCESS.EXEC rejects requests with missing pluginId', async () => {
    const handler = handleHandlers.get(IPC.PROCESS.EXEC)!;
    const result = await handler(createMockHostEvent(), { command: 'ls', args: [] });
    expect(result).toEqual({ stdout: '', stderr: 'Missing pluginId', exitCode: 1 });
  });

  it('PROCESS.EXEC rejects commands with path separators', async () => {
    const handler = handleHandlers.get(IPC.PROCESS.EXEC)!;
    const result = await handler(createMockHostEvent(), {
      pluginId: 'test-plugin',
      command: '/usr/bin/ls',
      args: [],
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Invalid command');
  });

  it('PROCESS.EXEC rejects commands not in the server-side manifest', async () => {
    vi.mocked(getAllowedCommands).mockReturnValue(['git']);
    const handler = handleHandlers.get(IPC.PROCESS.EXEC)!;
    const result = await handler(createMockHostEvent(), {
      pluginId: 'test-plugin',
      command: 'rm',
      args: ['-rf', '/'],
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('not allowed');
  });

  it('PROCESS.EXEC executes allowed commands and returns output', async () => {
    vi.mocked(getAllowedCommands).mockReturnValue(['node']);
    vi.mocked(execFile).mockImplementation(
      (_cmd: any, _args: any, _opts: any, callback: any) => {
        callback(null, 'v20.0.0', '');
        return {} as any;
      },
    );

    const handler = handleHandlers.get(IPC.PROCESS.EXEC)!;
    const result = await handler(createMockHostEvent(), {
      pluginId: 'test-plugin',
      command: 'node',
      args: ['--version'],
      projectPath: '/project',
    });
    expect(result).toEqual({ stdout: 'v20.0.0', stderr: '', exitCode: 0 });
  });

  // ── Log handlers ────────────────────────────────────────────────────

  it('GET_LOG_PATH handler returns the local log folder', async () => {
    const handler = handleHandlers.get(IPC.LOG.GET_LOG_PATH)!;
    const result = await handler(createMockHostEvent());
    expect(result).toMatch(/[\\/]\.clubhouse[\\/]logs$/);
  });
});

// ════════════════════════════════════════════════════════════════════════
// Composition: every channel the preload uses has a handler in main
// ════════════════════════════════════════════════════════════════════════
//
// ipc-channel-sync.test.ts checks that channel names appear in handler
// files; that passes for a handler module nobody registers (#2054). This
// test checks the real thing: it registers everything through
// registerAllHandlers(), then calls every function on the real preload API
// and requires a handler for each channel those calls invoke or send.

/** Calls every function in the preload API tree, so it reaches ipcRenderer. */
async function exercisePreloadApi(node: unknown, seen = new Set<unknown>()): Promise<void> {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    // The generic settings bridge builds `settings:<key>:get|save` from a
    // runtime key; settings-definitions tests cover those channels.
    if (node === preloadApi && key === 'settings') continue;
    if (typeof value === 'function') {
      try {
        // Arguments are placeholders: the preload forwards them, and the
        // test only cares which channel each call reaches.
        const result = (value as (...args: unknown[]) => unknown)('x', 'x', 'x', 'x', 'x');
        if (result && typeof (result as Promise<unknown>).then === 'function') {
          await (result as Promise<unknown>).catch(() => undefined);
        }
      } catch {
        // A function that rejects placeholder arguments before reaching IPC
        // simply contributes no channel.
      }
    } else {
      await exercisePreloadApi(value, seen);
    }
  }
}

/**
 * Preload channels that main doesn't register a handler for today. Each is
 * a real gap to fix in its own change. Keep this list exact: the test fails
 * when one gains a handler, so it can't go stale.
 */
const KNOWN_UNHANDLED_INVOKES = new Set<string>([
]);
const KNOWN_UNHANDLED_SENDS = new Set<string>([
]);

/** The MCP binding channels, registered at startup: the Clubhouse MCP always runs. */
const MCP_BINDING_INVOKES = new Set<string>([
  IPC.MCP_BINDING.BIND,
  IPC.MCP_BINDING.GET_BINDINGS,
  IPC.MCP_BINDING.REGISTER_WEBVIEW,
  IPC.MCP_BINDING.SET_DISABLED_TOOLS,
  IPC.MCP_BINDING.SET_INSTRUCTIONS,
  IPC.MCP_BINDING.UNBIND,
  IPC.MCP_BINDING.UNREGISTER_WEBVIEW,
]);

let preloadApi: Record<string, unknown>;

describe('preload ↔ main composition', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    handleHandlers.clear();
    onHandlers.clear();
    preloadInvoked.clear();
    preloadSent.clear();
    // Main's startup composition: registerAllHandlers(), plus the telemetry
    // renderer handlers that src/main/index.ts registers before it.
    registerAllHandlers();
    registerTelemetryRendererHandlers({ getMainWebContentsId: () => undefined, getConfiguredLevel: () => 'off' as never });
    preloadApi = (await import('../../preload/index')).api as unknown as Record<string, unknown>;
    await exercisePreloadApi(preloadApi);
  });

  it('reaches a meaningful share of the preload API', () => {
    // Guards the walk itself: if the preload mock stopped recording, every
    // later assertion would pass vacuously.
    expect(preloadInvoked.size).toBeGreaterThan(100);
    expect(preloadSent.size).toBeGreaterThan(0);
  });

  it('every channel the preload invokes has an ipcMain.handle handler', () => {
    const missing = [...preloadInvoked].filter((ch) => !everHandled.has(ch)).sort();
    expect(missing).toEqual([...KNOWN_UNHANDLED_INVOKES].sort());
  });

  it('every channel the preload sends has an ipcMain.on listener', () => {
    const missing = [...preloadSent].filter((ch) => !everOn.has(ch)).sort();
    expect(missing).toEqual([...KNOWN_UNHANDLED_SENDS].sort());
  });

  it('the MCP binding channels are all used by the preload, and registered at startup', () => {
    for (const ch of MCP_BINDING_INVOKES) expect(preloadInvoked.has(ch)).toBe(true);
    const missing = [...MCP_BINDING_INVOKES].filter((ch) => !everHandled.has(ch));
    expect(missing).toEqual([]);
  });
});

// ════════════════════════════════════════════════════════════════════════
// Host-sender guard enumeration: EVERY ipcMain.handle, ipcMain.on, and
// ipcMain.once registration from registerAllHandlers() (plus telemetry
// renderer startup handlers) must be structurally wrapped by
// assertHostSender / isHostSender.
// ════════════════════════════════════════════════════════════════════════

describe('host-sender guard coverage across all registered IPC channels (#4939)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installTestHostEntryUrl();
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
    registerAllHandlers();
    registerTelemetryRendererHandlers({ getMainWebContentsId: () => undefined, getConfiguredLevel: () => 'off' as never });
  });

  type RegisteredIpcHandler = { kind: 'handle' | 'on' | 'once'; channel: string; handler: (...args: unknown[]) => unknown };

  function collectAllRegistrations(): RegisteredIpcHandler[] {
    const entries: RegisteredIpcHandler[] = [];
    for (const [channel, handler] of everHandledHandlers.entries()) {
      entries.push({ kind: 'handle', channel, handler });
    }
    for (const [channel, handler] of everOnHandlers.entries()) {
      entries.push({ kind: 'on', channel, handler });
    }
    for (const [channel, handler] of everOnceHandlers.entries()) {
      entries.push({ kind: 'once', channel, handler });
    }
    return entries.sort((a, b) => `${a.kind}:${a.channel}`.localeCompare(`${b.kind}:${b.channel}`));
  }

  function findUnguardedRegistrations(entries: RegisteredIpcHandler[]): string[] {
    return entries
      .filter((e) => !isHostGuardedHandler(e.handler))
      .map((e) => `${e.kind}:${e.channel}`);
  }

  it('guards every registered ipcMain.handle, ipcMain.on, and ipcMain.once channel', () => {
    const entries = collectAllRegistrations();
    // Non-vacuous check: registerAllHandlers() registers hundreds of invoke handlers plus .on listeners.
    expect(entries.filter((e) => e.kind === 'handle').length).toBeGreaterThan(600);
    expect(entries.filter((e) => e.kind === 'on').length).toBeGreaterThan(10);

    const unguarded = findUnguardedRegistrations(entries);
    expect(
      unguarded,
      'Every registered ipcMain.handle / ipcMain.on / ipcMain.once channel must use withHostSender, withHostValidatedArgs, withHostListener, or withHostValidatedListener',
    ).toEqual([]);
  });

  it('flags an unguarded ipcMain.once registration while allowing a guarded one (#4991)', () => {
    const unguardedChannel = 'test:unguarded-once-channel';
    const guardedChannel = 'test:guarded-once-channel';
    try {
      ipcMain.once(guardedChannel, withHostListener(() => {}, guardedChannel));
      expect(findUnguardedRegistrations(collectAllRegistrations())).toEqual([]);

      ipcMain.once(unguardedChannel, () => {});
      expect(findUnguardedRegistrations(collectAllRegistrations())).toEqual([`once:${unguardedChannel}`]);
    } finally {
      for (const ch of [unguardedChannel, guardedChannel]) {
        onceHandlers.delete(ch);
        everOnce.delete(ch);
        everOnceHandlers.delete(ch);
      }
    }
  });

  it('refuses subframe, webview guest, destroyed, and null-senderFrame senders on every guarded channel and logs meta.channel', () => {
    const guardedEntries = collectAllRegistrations();
    expect(guardedEntries.length).toBeGreaterThan(600);

    const badEvents = [
      ['subframe_sender', createMockHostEvent({ subframeUrl: 'https://frame.example/page.html' })],
      ['non_window_sender', createMockHostEvent({ type: 'webview', url: 'https://example.com/' })],
      ['destroyed_or_missing_sender', createMockHostEvent({ destroyed: true })],
      ['null_sender_frame', createMockHostEvent({ nullSenderFrame: true })],
    ] as const;

    const quietTeardownChannels = new Set<string>([
      IPC.TELEMETRY.EMIT,
      IPC.TELEMETRY.RENDERER_READY,
    ]);
    const teardownReasons = new Set<string>([
      'destroyed_or_missing_sender',
      'null_sender_frame',
    ]);

    for (const { kind, channel, handler } of guardedEntries) {
      for (const [expectedReason, badEvent] of badEvents) {
        vi.mocked(logService.appLog).mockClear();
        if (kind === 'on' || kind === 'once') {
          expect(() => handler(badEvent), `${kind}:${channel} must refuse ${expectedReason} without throwing`).not.toThrow();
        } else {
          expect(() => handler(badEvent), `${kind}:${channel} must refuse ${expectedReason}`).toThrow(HOST_SENDER_REFUSED_ERROR);
        }
        const expectedLevel =
          kind === 'on' && quietTeardownChannels.has(channel) && teardownReasons.has(expectedReason)
            ? 'debug'
            : 'warn';
        expect(logService.appLog, `${kind}:${channel} must log core:security with meta.channel`).toHaveBeenCalledWith(
          'core:security',
          expectedLevel,
          'Blocked IPC request from non-host sender',
          expect.objectContaining({ meta: { channel, reason: expectedReason } }),
        );
      }
    }
  });
});
