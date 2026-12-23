import { setChatFileExpiryCheck } from './services/agent-runtime/chat-files';
import { isExpiredMessageFile } from './services/clubhouse-mcp/tools/message-file-store';
import { nativeFileSaveRuntime } from './services/native-file-save-binding';
import { initializeDurableProjects, setDeletionCleanup } from './services/agent-config';
import * as path from 'path';
import * as fs from 'fs';
import { app, BrowserWindow, ipcMain, powerMonitor, session, net, protocol } from 'electron';
import { cleanupTranscriptStaging } from './services/agent-runtime/chat-transcript';
import { sweepHandoffQuarantines } from './services/handoff-quarantine';
import { scheduleChatMediaPrune } from './services/agent-runtime/chat-media-retention';
import { scheduleOrphanTranscriptSweep } from './services/agent-runtime/chat-transcript-orphans';
import { registerAllHandlers } from './ipc';
import { setHostEntryUrl } from './ipc/host-sender';
import { stopPeerNetworks } from './ipc/mcp-binding-handlers';
import { startStaleSweep as startPtyStaleSweep, stopStaleSweep as stopPtyStaleSweep } from './services/pty-manager';
import { cleanupWatchesForWebContents, getActiveWatchCount, stopAllWatches } from './services/file-watch-service';
import { startStaleSweep as startHeadlessStaleSweep, stopStaleSweep as stopHeadlessStaleSweep } from './services/headless-manager';
import { buildMenu } from './menu';
import { getSettings as getThemeSettings } from './services/theme-service';
import { getThemeColorsForTitleBar } from './title-bar-colors';
import * as safeMode from './services/safe-mode';
import { appLog } from './services/log-service';
import { getSettings as getLoggingSettings } from './services/log-settings';
import { removeCompanionState } from './services/companion-state-cleanup';
import { startMainStallMonitor } from './services/main-stall-monitor';
import { installProcessErrorHandlers } from './process-error-handlers';
import { startPeriodicChecks as startUpdateChecks, stopPeriodicChecks as stopUpdateChecks, applyUpdateOnQuit, shouldAutoCheckOnStartup } from './services/auto-update-service';
import { startPeriodicPluginUpdateChecks, stopPeriodicPluginUpdateChecks } from './services/plugin-update-service';
import * as annexServer from './services/annex-server';
import { startDevicePresence, stopDevicePresence } from './services/annex-device-presence';
import { bridgeServer as mcpBridgeServer } from './services/clubhouse-mcp';
import { unpublishCliEndpoint } from './services/cli-endpoint';
import { flushAllPending as flushPendingBroadcasts } from './util/ipc-broadcast';
import { preWarmShellEnvironment } from './util/shell';
import { loadPendingResume } from './services/restart-session-service';
import { applyWindowSecurityGuards } from './window-security-guards';
import { installBrowserSessionGuard } from './browser-session-guard';
import { installAppPermissionHandlers } from './services/app-permissions';
import { installClientCertificatePolicy } from './client-certificate-policy';
import { generateCspNonce, getCspNonce, buildProductionCsp } from './csp-nonce';
import { createBeforeQuitHandler } from './shutdown-guard';
import { confirmQuitWithUnsavedChanges, installUnsavedChangesGuard } from './unsaved-changes-guard';
import { runAppShutdown, setShutdownBegin } from './services/app-shutdown';
import { suspendAnnexVoice } from './services/annex-voice-lifecycle';
import { initProtocolHandler } from './services/protocol-service';
import { resolvePluginModulePath, pluginModuleResponseHeaders } from './plugin-protocol';
import {
  PLUGIN_ISOLATED_RUNTIME_ARG,
  PLUGIN_ISOLATION_PROBE_ARG,
  PLUGIN_PROTOCOL_SCHEME,
  PLUGIN_SANDBOX_PROTOCOL_SCHEME,
} from '../shared/plugin-protocol-url';
import {
  beginPluginIsolationProbeIpcTap,
  installPluginIsolationProbe,
  isPluginIsolationProbeEnabled,
} from './plugin-isolation-probe';
import {
  installPluginIsolatedRuntime,
  isPluginIsolatedRuntimeEnabled,
  shutdownPluginIsolatedRuntime,
} from './services/plugin-isolation-runtime';
import { pluginBroker } from './services/plugin-broker';
import { getCommunityPluginsDir } from './services/plugin-discovery';
import { getGlobalPluginDataDir } from './services/plugin-storage';
import { cleanupRetiredPluginData } from './services/retired-plugin-cleanup';
import { cleanupRemovedBlueprintData } from './services/removed-blueprints-cleanup';
import { removeSavedChatCliDenylist } from './services/retired-chat-cli-denylist';
import { archiveSavedDispatcherLead } from './services/retired-dispatcher-lead';
import * as projectStore from './services/project-store';
import { initTelemetry, recordAppSession, flushBeforeExit, tel, ATTR } from './telemetry';
import { installCrashTelemetry } from './telemetry/crash-handlers';
import { installRendererRecovery, markAppQuitting } from './renderer-recovery';
import { installHealthTelemetry } from './telemetry/health';
import { installWorkspaceTelemetry } from './telemetry/workspace-gauges';
import {
  checkPreviousSession,
  completeStartup,
  installLifecycleTelemetry,
  markStartup,
} from './telemetry/lifecycle';
import { onRendererReady } from './telemetry/renderer-bridge';
import { registerTelemetryRendererHandlers } from './ipc/telemetry-renderer-handlers';
import { configuredRecordingLevel } from './telemetry/bootstrap';
import { installAgentTelemetry } from './telemetry/agent-telemetry';
import { installChatTelemetry } from './telemetry/chat-telemetry';
import { startUsageAttributionLog } from './services/agent-runtime/usage-attribution-log';
import { startUsageStore, usageRecordingAllowed, usageStoreDir } from './services/usage-attribution-store';
import { installHelperUsageTelemetry } from './telemetry/helper-usage';
import { installActionsTelemetry } from './telemetry/actions-telemetry';
import { getBaseDirPath } from './services/base-dir';
import { redactDiagText } from './telemetry/diag';
import { getLogDir } from './telemetry/local-control';
import { installIpcTelemetry } from './telemetry/ipc-telemetry';
import { installOsSessionEndFlush } from './os-session-end';
import { getAgentOrchestrator } from './services/agent-registry';
import { NEW_CHROME_ARG } from '../shared/chrome-flag';
import { windowsPtyLaunchArgs } from './util/windows-pty';
import { newChromeEnabled, titleBarOptions } from './window-chrome';
import { isPreviewEligible } from './services/preview-eligible';
import { isChatEnabled } from './services/chat-runtime-settings';
import { shutdownFeedback, startFeedback } from './services/framebriar';
import { installHelperDeliverySeam } from './services/clubhouse-mcp/tools/helper-delivery-seam';
import { codeOf } from './services/managed-agents/log-code';
import { noteEarlierRun } from './services/welcome-tour-state';
import { coordinateStartupDecision } from './services/startup-decision';
import { openStartupStatus } from './services/annex-startup-status';
import { awaitStartupChoice, recordStartupChoice, markStartupReady, blockStartup } from './services/startup-status';

// On macOS, Electron's readable PTY handles can occupy the default four libuv
// workers indefinitely, starving every fs.promises operation after an agent
// starts. Force libuv to initialize a larger app pool, then remove only the
// value injected here so spawned agent processes do not inherit 64 workers.
if (process.platform === 'darwin' && !process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = '64';
  fs.stat(process.execPath, () => {});
  delete process.env.UV_THREADPOOL_SIZE;
}

// Allow overriding userData path for running multiple isolated instances (e.g. testing,
// dual-instance Annex V2 workflows). Must be set before app.name so that any early
// app.getPath('userData') calls after 'ready' resolve to the custom directory.
if (process.env.CLUBHOUSE_USER_DATA) {
  app.setPath('userData', process.env.CLUBHOUSE_USER_DATA);
  // Several app-owned registries intentionally live below app.getPath('home')
  // rather than userData. Redirect home as well for explicitly isolated
  // instances so E2E workers and Annex dual-instance tests cannot share
  // projects, agent state, or group-project state with another app process.
  app.setPath('home', process.env.CLUBHOUSE_USER_DATA);
}

// Before anything writes to userData: did Clubhouse run here before? The
// welcome tour (#2814) tells an upgrader with no projects from someone new.
noteEarlierRun();

// Opt-in telemetry export, off by default. Reads its settings after
// the userData override above; when enabled, the SDK chunk loads in the
// background and never blocks `ready`. When disabled, nothing is imported.
initTelemetry();
// Renderer → main telemetry IPC and crash/hang signals (spec §4.2, §6.2).
// Both are inert while telemetry is off.
registerTelemetryRendererHandlers({
  getMainWebContentsId: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.id : undefined),
  getConfiguredLevel: () => configuredRecordingLevel(),
});
installCrashTelemetry();
// A renderer that dies is logged and the window reloaded (#4507).
installRendererRecovery();
installLifecycleTelemetry();
// OS shutdown, restart and logoff skip before-quit on Windows: flush synchronously then.
installOsSessionEndFlush();
installAgentTelemetry(getAgentOrchestrator);
installChatTelemetry();
installHelperUsageTelemetry({ ledgerFile: path.join(getBaseDirPath(), 'helper-decisions.json') });
// Not telemetry: local usage records and log lines, written only as the logging settings allow.
startUsageStore({ dir: usageStoreDir(getLogDir()), recording: () => usageRecordingAllowed(getLoggingSettings()), redact: redactDiagText });
startUsageAttributionLog();
// Before registerAllHandlers, so every app invoke handler is timed at the
// Detailed level. Telemetry's own handlers (registered above) stay untimed.
installIpcTelemetry(ipcMain);
// The startup span (§4.1) ends when the main window's initApp() resolves.
onRendererReady((atMs, marks) => { markStartupReady(); completeStartup(marks, undefined, atMs); });

// Set the app name early so the dock, menu bar, and notifications all say "Clubhouse"
// instead of "Electron" during development.
app.name = 'Clubhouse';

// Windows requires an explicit AppUserModelID for toast notifications to work.
// This must match the ID used by the Squirrel installer's Start Menu shortcut
// so Windows can associate notifications with the correct app.
if (process.platform === 'win32') {
  app.setAppUserModelId('com.mason-allen.clubhouse');
}

// Register the custom plugin-module scheme as privileged. MUST run before the
// app 'ready' event (i.e. at module load), per Electron. `standard` makes
// relative ESM imports resolve via normal URL resolution; `secure` keeps it a
// secure context; `supportFetchAPI` + `corsEnabled` let the dev renderer
// (http://localhost) import cross-origin when the handler returns ACAO. The
// handler itself is wired after 'ready' (see below).
const privilegedSchemes: Electron.CustomScheme[] = [
  {
    scheme: PLUGIN_PROTOCOL_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
];
if (isPluginIsolationProbeEnabled() || isPluginIsolatedRuntimeEnabled()) {
  privilegedSchemes.push({
    scheme: PLUGIN_SANDBOX_PROTOCOL_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  });
}
protocol.registerSchemesAsPrivileged(privilegedSchemes);

// Catch-all handlers for truly unexpected errors. Lines logged before the
// recorder is ready are held and written once it is (#2301).
installProcessErrorHandlers();


declare const MAIN_WINDOW_WEBPACK_ENTRY: string;
declare const MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY: string;

if (require('electron-squirrel-startup')) {
  app.quit();
}

let mainWindow: BrowserWindow | null = null;
let startupCanCreateWindow = false;

// Register the clubhouse:// protocol and acquire the single-instance lock as
// early as possible. If another instance already holds the lock, this one
// hands its protocol argv to the running instance (via second-instance) and
// quits immediately.
const gotInstanceLock = initProtocolHandler({
  getWindow: () => mainWindow,
  listProjects: () => projectStore.list(),
});
if (!gotInstanceLock) {
  app.quit();
}

function getThemeColors(): { bg: string; mantle: string; text: string } {
  try {
    const { themeId } = getThemeSettings();
    return getThemeColorsForTitleBar(themeId);
  } catch {
    return getThemeColorsForTitleBar('catppuccin-mocha');
  }
}

const createWindow = (): void => {
  if (!startupCanCreateWindow) return;
  const themeColors = getThemeColors();

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: false,
    icon: path.resolve(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    // macOS keeps the traffic lights; Windows and Linux
    // draw themed controls over the app's title bar (window-chrome.ts).
    ...titleBarOptions(process.platform, themeColors),
    backgroundColor: themeColors.bg,
    webPreferences: {
      preload: MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: true,
      // The chrome layout and pty backend are fixed per session; preload reads
      // them synchronously.
      additionalArguments: [
        ...(newChromeEnabled() ? [NEW_CHROME_ARG] : []),
        ...windowsPtyLaunchArgs(),
        ...(isPluginIsolationProbeEnabled() ? [PLUGIN_ISOLATION_PROBE_ARG] : []),
        ...(isPluginIsolatedRuntimeEnabled() ? [PLUGIN_ISOLATED_RUNTIME_ARG] : []),
      ],
    },
  });

  markStartup('create_window_start');
  mainWindow.loadURL(MAIN_WINDOW_WEBPACK_ENTRY);
  // A main window that never loads also ends the startup span, as a failure.
  mainWindow.webContents.once('did-fail-load', (_event, _code, _desc, _url, isMainFrame) => {
    if (isMainFrame) completeStartup(undefined, 'window_load_failed');
  });

  // Apply security guards (will-navigate, setWindowOpenHandler, will-attach-webview)
  applyWindowSecurityGuards(mainWindow, MAIN_WINDOW_WEBPACK_ENTRY);


  installUnsavedChangesGuard(mainWindow);

  // Clean up file watchers once the window is gone. Not on 'close': unsaved
  // edits can still cancel that, and the window then needs its watches (#6130).
  const contentsId = mainWindow.webContents.id;
  mainWindow.on('closed', () => {
    cleanupWatchesForWebContents(contentsId);
  });

  // Show window once the renderer is ready (avoids white flash on startup).
  mainWindow.once('ready-to-show', () => {
    markStartup('window_ready_to_show');
    mainWindow?.show();
  });

  if (process.env.NODE_ENV === 'development' || !app.isPackaged) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }
};

installClientCertificatePolicy(app);

const startupLifetime = new AbortController();

app.on('ready', async () => {
  void cleanupTranscriptStaging();
  void sweepHandoffQuarantines();
  // Crash-orphaned terminal file drops are reclaimed here, not only when Annex starts (#4107).
  annexServer.reclaimTerminalDropStorage();
  // Chat media is capped across agents (#2828); check once a few minutes after startup.
  scheduleChatMediaPrune(5 * 60_000);
  // Once per profile: transcripts left by agents deleted before they were removed with them (#4485).
  scheduleOrphanTranscriptSweep();
  // Pre-warm the shell environment cache in background so the first agent
  // wake doesn't pay the 500ms–2s login shell penalty.
  preWarmShellEnvironment();

  // Safe mode: check --safe-mode flag or startup marker crash counter.
  // Must run before registerAllHandlers(), which reads CLUBHOUSE_SAFE_MODE
  // when initializing trusted manifests.
  markStartup('ready');
  const crashLoop = safeMode.shouldShowSafeModeDialog();
  try {
    let chosen: boolean;
    if (crashLoop && !process.argv.includes('--safe-mode')) {
      awaitStartupChoice();
      chosen = await coordinateStartupDecision({
        prompt: safeMode.handleSafeModeStartupAsync, openStatus: openStartupStatus, signal: startupLifetime.signal,
      });
    } else chosen = safeMode.handleSafeModeStartup();
    if (startupLifetime.signal.aborted) return;
    recordStartupChoice(chosen);
  } catch {
    blockStartup();
    appLog('core:safe-mode', 'error', 'Startup is blocked; a local safe-mode decision or status teardown did not complete.');
    return;
  }
  recordAppSession();
  checkPreviousSession(crashLoop);
  installHealthTelemetry();
  installWorkspaceTelemetry({
    projectCount: async () => (await projectStore.list()).length,
    activeWatchCount: getActiveWatchCount,
  });

  setChatFileExpiryCheck(isExpiredMessageFile);
  setHostEntryUrl(MAIN_WINDOW_WEBPACK_ENTRY);
  const untapProbeIpc = beginPluginIsolationProbeIpcTap();
  markStartup('register_ipc_start');
  registerAllHandlers();
  markStartup('register_ipc_end');
  untapProbeIpc();
  // E2E only: a no-op unless unpackaged and asked for (#2490).
  installHelperDeliverySeam();
  // E2E only: dormant isolation container spike probe (#4939).
  installPluginIsolationProbe();
  // Dormant in production: isolated plugin runtime host (#4939 step 4).
  installPluginIsolatedRuntime();
  buildMenu();

  // A paired device's voice call can't outlive this host going to sleep (voice broker contract).
  powerMonitor.on('suspend', () => {
    void suspendAnnexVoice().catch((err) => {
      appLog('core:annex', 'warn', 'Could not end paired-device voice calls on sleep', { meta: { code: codeOf(err) } });
    });
  });

  // Resume satellite connections when the machine wakes from sleep
  // and notify clipboard guard to defer reads during pasteboard warmup.
  powerMonitor.on('resume', () => {
    try {
      const { notifyResume } = require('./services/clipboard-guard');
      notifyResume();
    } catch { /* clipboard guard may not be loaded */ }
    try {
      const annexClient = require('./services/annex-client');
      annexClient.resumeAllConnections();
    } catch { /* annex client may not be loaded */ }
    // The network may have changed while asleep: advertise again on it (#1921).
    try { annexServer.republishAdvertisement(); } catch { /* telemetry-exempt: Annex may not be running */ }
    // Reconcile persisted Scribe inactivity waits against live awake targets (#4753).
    try {
      const { notifyScribeInactivityResume } = require('./services/scribe/inactivity-alerts');
      notifyScribeInactivityResume();
    } catch { /* telemetry-exempt: Scribe inactivity engine may not be loaded */ }
  });

  appLog('core:startup', 'info', `Clubhouse v${app.getVersion()} starting`, {
    meta: {
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
      node: process.versions.node,
      chrome: process.versions.chrome,
      packaged: app.isPackaged,
      modules: process.versions.modules,
      nativeFileSave: nativeFileSaveRuntime(),
      // What's in force for this launch, not what's saved. scripts/ci/stable-candidate.mjs reads these.
      previewEligible: isPreviewEligible(),
      newChrome: newChromeEnabled(),
      chatEnabled: isChatEnabled(),
    },
  });

  // Generate a per-run CSP nonce before creating any windows.
  // The nonce is injected into index.html and the CSP header so that inline
  // scripts (import map, flash-prevention) are allowed while unsafe-inline is
  // removed from script-src. Only applied to file:// (production) requests —
  // dev mode uses the webpack dev server which has its own CSP relaxations.
  const cspNonce = generateCspNonce();

  // Intercept file:// requests so we can inject the nonce into index.html.
  // All other file:// requests are passed through unchanged.
  session.defaultSession.protocol.handle('file', async (request) => {
    const rawPath = decodeURIComponent(
      new URL(request.url).pathname,
    );
    // On Windows, pathname is '/C:/path' — strip the leading slash.
    const filePath = process.platform === 'win32' && /^\/[A-Za-z]:\//.test(rawPath)
      ? rawPath.slice(1)
      : rawPath;

    if (path.basename(filePath) === 'index.html') {
      try {
        const html = await fs.promises.readFile(filePath, 'utf-8');
        return new Response(html.replace(/%%NONCE%%/g, cspNonce), {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      } catch {
        // Fall through to default handling if read fails
      }
    }

    return net.fetch(request as unknown as Request, { bypassCustomProtocolHandlers: true });
  });

  // The Browser's webview session gets its own file:// gate (#3869).
  installBrowserSessionGuard();

  // Explicit permission handling for app windows and the Browser webview session,
  // installed before the first window loads.
  installAppPermissionHandlers(MAIN_WINDOW_WEBPACK_ENTRY);

  // Serve plugin modules over the custom same-origin `clubhouse-plugin:` scheme
  // (Part B). The path is resolved + validated symlink-safely against the
  // plugins root; relative imports inside a module resolve back through this
  // same handler (the version prefix in the path propagates to siblings, giving
  // cache-busting). CORS header lets the dev renderer (http origin) import it too.
  session.defaultSession.protocol.handle(PLUGIN_PROTOCOL_SCHEME, async (request) => {
    try {
      const realPath = await resolvePluginModulePath(
        request.url,
        getCommunityPluginsDir(),
        (p) => fs.promises.realpath(p),
      );
      const source = await fs.promises.readFile(realPath, 'utf-8');
      tel.count('clubhouse.plugin.protocol.requests', 1, [ATTR.pluginProtocolResult('ok')]);
      // CORS header is required: importing this scheme is always cross-origin
      // from the file://-or-http:// renderer. See pluginModuleResponseHeaders.
      return new Response(source, { headers: pluginModuleResponseHeaders() });
    } catch (err) {
      const denied = err instanceof Error && /^(Invalid plugin module URL|Access denied)/.test(err.message);
      tel.count('clubhouse.plugin.protocol.requests', 1, [ATTR.pluginProtocolResult(denied ? 'denied' : 'not_found')]);
      appLog('core:plugins', 'warn', 'clubhouse-plugin: request denied', {
        meta: { url: request.url, error: err instanceof Error ? err.message : String(err) },
      });
      return new Response('Not found', { status: 404 });
    }
  });

  // Enforce CSP via HTTP header on the main-frame HTML response (production only).
  // This replaces the <meta> CSP tag that was removed from index.html.
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (details.resourceType === 'mainFrame' && details.url.startsWith('file://')) {
      const baseCsp = buildProductionCsp(getCspNonce());
      const csp = (isPluginIsolationProbeEnabled() || isPluginIsolatedRuntimeEnabled())
        ? `${baseCsp}; frame-src 'self' ${PLUGIN_SANDBOX_PROTOCOL_SCHEME}:`
        : baseCsp;
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [csp],
        },
      });
    } else {
      callback({ responseHeaders: details.responseHeaders });
    }
  });

  // Each project's agent records are checked behind the window (#4460). The
  // pass starts before the window exists, so the renderer's first read of a
  // project waits for that project.
  try {
    const projects = await projectStore.list();
    void initializeDurableProjects(projects);
  } catch (err) {
    appLog('core:agent-config', 'warn', 'Could not initialize project agent settings', { meta: { error: err instanceof Error ? err.message : String(err) } });
  }
  // Before the window, so no delete there is too early to end the agent's connections (#4598).
  setDeletionCleanup(async (agentId) => (await import('./services/disposed-helper-cleanup')).endConnectionsOf(agentId));
  if (startupLifetime.signal.aborted) return;
  startupCanCreateWindow = true;
  createWindow();

  // Everything below starts after the window does, so the window isn't created late (#4460).

  // In the background, never blocking startup: the settings migration (D61), and the built-in
  // agent parts (#2902) install or update, then sleeping legacy-configured agents switch to managed once (D59).
  void import('./services/managed-agents/auto-migrate').then(({ startManagedAtAppStart }) => startManagedAtAppStart(
    () => import('./services/managed-agents').then(({ ensureBuiltinsOnce }) => ensureBuiltinsOnce()),
  )).catch((err) => {
    appLog('core:managed', 'warn', 'The managed agents startup work stopped', { meta: { code: codeOf(err) } });
  });
  // The app event bus (#2950): fed from here on, then "Clubhouse started" once subscribers listen.
  void import('./services/app-event-sources').then(async ({ startAppEventSources, publishAppStarted }) => {
    await startAppEventSources();
    // A deleted orchestrator's disposed helpers go with it, and once, those left from before (#3186).
    try {
      const { startDisposedHelperCleanup, removeOrphanedDisposedHelpersOnce } = await import('./services/disposed-helper-cleanup');
      startDisposedHelperCleanup();
      void removeOrphanedDisposedHelpersOnce().catch((err) => {
        appLog('core:agent-config', 'warn', 'The disposed helper cleanup stopped', { meta: { code: codeOf(err) } });
      });
    } catch (err) {
      appLog('core:agent-config', 'warn', 'The disposed helper cleanup did not start', { meta: { code: codeOf(err) } });
    }
    // Actions (#2918) subscribe before "Clubhouse started" goes out.
    try {
      const { startActions, observeActions } = await import('./services/actions');
      // Telemetry listens first, so the "Clubhouse started" triggers are counted. It never changes a run.
      installActionsTelemetry(observeActions);
      await startActions();
    } catch (err) {
      appLog('core:actions', 'error', 'Actions did not start', { meta: { code: codeOf(err) } });
    }
    // The Dispatcher's hidden upkeep and check-ins (#3040) are Actions, so they start after them.
    try {
      const { startDispatcherBackground } = await import('./services/dispatcher/dispatcher-background');
      startDispatcherBackground();
    } catch (err) {
      appLog('core:dispatcher', 'warn', 'The Dispatcher background work did not start', { meta: { code: codeOf(err) } });
    }
    // Helper ownership: questions and reports wait for a sleeping owner, and shoulder taps remind owners of their helpers.
    try {
      const { startHelperOwnership } = await import('./services/helper-ownership');
      if (!startupLifetime.signal.aborted) startHelperOwnership();
    } catch (err) {
      appLog('core:orchestration', 'warn', 'Helper ownership did not start', { meta: { code: codeOf(err) } });
    }
    // Durable-agent quota stall & near-limit alerting (#4764, Stage 1 of #4763).
    try {
      const { startQuotaStallMonitor } = await import('./services/quota-stall-monitor');
      if (!startupLifetime.signal.aborted) stopQuotaStallMonitor = startQuotaStallMonitor();
    } catch (err) {
      appLog('core:dispatcher', 'warn', 'The quota stall monitor did not start', { meta: { code: codeOf(err) } });
    }
    // Deterministic host-owned Scribe inactivity alerts (#4753, part of #4748).
    try {
      const { startScribeInactivityEngine } = await import('./services/scribe/inactivity-alerts');
      if (!startupLifetime.signal.aborted) stopScribeInactivityEngine = startScribeInactivityEngine();
    } catch (err) {
      appLog('core:scribe', 'warn', 'The Scribe inactivity engine did not start', { meta: { code: codeOf(err) } });
    }
    // Opt-in durable-agent safe-point Auto failover (#4766, Stage 3 of #4763).
    try {
      const { startDurableAgentAutoFailover } = await import('./services/durable-agent-auto-failover');
      if (!startupLifetime.signal.aborted) stopDurableAutoFailover = startDurableAgentAutoFailover();
    } catch (err) {
      appLog('core:agent', 'warn', 'The durable-agent Auto failover monitor did not start', { meta: { code: codeOf(err) } });
    }
    // Time-bounded Scribe runtime loop (#4755, part of #4748).
    try {
      const { startScribeRuntime } = await import('./services/scribe/scribe-runtime');
      if (!startupLifetime.signal.aborted) stopScribeRuntime = startScribeRuntime();
    } catch (err) {
      appLog('core:scribe', 'warn', 'The Scribe runtime did not start', { meta: { code: codeOf(err) } });
    }
    startDevicePresence();
    publishAppStarted();
  }).catch((err) => {
    appLog('core:app-events', 'warn', 'The app event bus did not start', { meta: { code: codeOf(err) } });
  });
  // Commits, branch switches and remote-tracking updates for the bus (#2955).
  void import('./services/git-watcher').then(({ startGitWatcher }) => startGitWatcher()).catch((err) => {
    appLog('core:app-events', 'warn', 'The git watcher did not start', { meta: { code: codeOf(err) } });
  });
  // Provider profiles were removed (#2749): one log line, once, for anyone who had saved some.
  void import('./services/provider-profiles-removed').then(async ({ noteRemovedProviderProfiles, postRemovedProfilesNotice }) => {
    await noteRemovedProviderProfiles();
    await postRemovedProfilesNotice();
  }).catch((err) => {
    appLog('core:agent', 'warn', 'Could not check for removed provider profiles', { meta: { code: codeOf(err) } });
  });

  // Framebriar screenshot feedback: restores enrollment and resumes queued reports.
  startFeedback();

  // Start periodic update checks (respects user's autoUpdate setting).
  // Skipped for unpackaged builds (dev / E2E) so a mid-run "update ready"
  // banner can't overlay the UI and flake unrelated tests. Manual checks
  // still work via the "check for updates" action.
  if (shouldAutoCheckOnStartup()) {
    startUpdateChecks();
  }

  // Start periodic plugin update checks
  startPeriodicPluginUpdateChecks();

  // Plugin companion agents were removed in Clubhouse 1.0: delete their workspaces.
  void removeCompanionState(app.getPath('home'));

  // Delete what removed plugins left behind: built-ins (Hub, Sessions, Agent
  // Queue) and the retired Workshop plugins (Lounge, KanBoss, Bug Report).
  projectStore.list()
    .then((projects) => cleanupRetiredPluginData({
      globalPluginDataDir: getGlobalPluginDataDir(),
      communityPluginsDir: getCommunityPluginsDir(),
      projects,
    }))
    .catch((err) => {
      appLog('core:plugins', 'warn', `Retired plugin cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
    });

  // Blueprints were removed: delete each project's saved `.clubhouse/blueprints/`
  // once. Never throws; logs what it removed.
  projectStore.list()
    .then((projects) => cleanupRemovedBlueprintData({
      projects,
      markerFile: path.join(app.getPath('home'), '.clubhouse', 'removed-feature-cleanup', 'blueprints.json'),
    }))
    .catch((err) => {
      appLog('core:startup', 'warn', `Blueprint data cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
    });

  // The remote chat CLI kill switch is gone (#3515): drop the list older builds saved.
  void removeSavedChatCliDenylist(app.getPath('userData'));
  // Lead is retired (#5646): move the Lead record and outbox older builds saved into retired-recovery/.
  void archiveSavedDispatcherLead(app.getPath('userData'));

  // Start stale session sweeps (safety net for leaked sessions)
  // Logs main-process stalls of a second or more with what was running (#3230).
  startMainStallMonitor();
  startPtyStaleSweep();
  startHeadlessStaleSweep();

  // Check for pending session resumes from a previous update restart.
  // Just log here — the renderer reads the file via GET_PENDING_RESUMES IPC
  // and clears it after processing. We don't clear here to avoid a race
  // condition where the file is deleted before the renderer reads it.
  loadPendingResume().then((pendingState) => {
    if (pendingState && pendingState.sessions.length > 0) {
      appLog('core:startup', 'info', `Found ${pendingState.sessions.length} sessions to resume after update`);
    }
  }).catch((err) => {
    appLog('core:startup', 'error', `Failed to load pending resumes: ${err instanceof Error ? err.message : String(err)}`);
  });

  // macOS notification permission is triggered on-demand when the user
  // sends their first test notification or an agent event fires.
  // The app must be codesigned (even ad-hoc) for macOS to show the prompt.
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (!startupCanCreateWindow) return;
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// Quit, the update restart and the app restart share one shutdown (#2053);
// this is what it stops first, before the agents.
let stopQuotaStallMonitor: (() => void) | null = null;
let stopScribeInactivityEngine: (() => void) | null = null;
let stopDurableAutoFailover: (() => void) | null = null;
let stopScribeRuntime: (() => void) | null = null;
setShutdownBegin(() => {
  startupCanCreateWindow = false;
  startupLifetime.abort();
  blockStartup();
  stopQuotaStallMonitor?.();
  stopQuotaStallMonitor = null;
  stopScribeInactivityEngine?.();
  stopScribeInactivityEngine = null;
  stopDurableAutoFailover?.();
  stopDurableAutoFailover = null;
  stopScribeRuntime?.();
  stopScribeRuntime = null;
  stopDevicePresence();
  stopUpdateChecks();
  stopPeriodicPluginUpdateChecks();

  // Flush any pending throttled IPC broadcasts before tearing down
  flushPendingBroadcasts();

  stopPtyStaleSweep();
  stopHeadlessStaleSweep();
  shutdownPluginIsolatedRuntime('shutdown');
  pluginBroker.revokeAll('shutdown');
  stopPeerNetworks();
  annexServer.stop();
  mcpBridgeServer.stop();
  unpublishCliEndpoint();
  stopAllWatches();
  void import('./services/git-watcher').then(({ stopGitWatcher }) => stopGitWatcher()).catch((): void => undefined);
  // Bounded; queued feedback stays on disk for the next run.
  void shutdownFeedback();
});

app.on('before-quit', createBeforeQuitHandler({
  // Reached only once the quit is confirmed.
  shutdown: (after) => {
    markAppQuitting();
    return runAppShutdown('quit', after);
  },
  flushTelemetry: () => flushBeforeExit(),
  applyUpdateOnQuit,
  appQuit: () => app.quit(),
  confirmQuit: () => confirmQuitWithUnsavedChanges(mainWindow),
  onCleanupError: (operation, error) => {
    appLog('core:shutdown', 'error', `Failed to ${operation}: ${error instanceof Error ? error.message : String(error)}`);
  },
}));
