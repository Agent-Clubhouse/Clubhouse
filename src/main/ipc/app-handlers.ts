import { registerUsageLedgerHandler } from './usage-ledger-handlers';
import { setRemoteAppRestartHost } from '../services/remote-app-settings-host';
import { readUsageSummary } from '../services/usage-summary';
import { USAGE_SUMMARY_DAYS, type UsageSummaryDays, type UsageSummaryOptions } from '../../shared/usage-summary';
import { execSync } from 'child_process';
import { ACCESS_LEVELS, isAccessLevel } from '../../shared/agent-access';
import { app, BrowserWindow, clipboard, ipcMain, nativeImage, shell } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { ArchInfo, BadgeSettings, LoggingSettings, NotificationSettings } from '../../shared/types';
import { getCliInstallStatus, installCli, uninstallCli } from '../services/cli-install';
import * as notificationService from '../services/notification-service';
import { bootThemePackForSelection, currentBootTheme } from '../services/theme-migration';
import * as themeService from '../services/theme-service';
import { THEME_APPEARANCES, type ThemeSelectionChange } from '../../shared/theme-pairs';
import { resolveThemeReplacement } from '../../shared/theme-replacements';
import * as orchestratorSettings from '../services/orchestrator-settings';
import { getProvider } from '../orchestrators';
import { onOrchestratorHookServerChanged } from '../services/hook-server-toggle';
import * as headlessSettings from '../services/headless-settings';
import * as freeAgentSettings from '../services/free-agent-settings';
import * as orchestrationSettings from '../services/orchestration-settings';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import * as badgeSettings from '../services/badge-settings';

import * as autoUpdateService from '../services/auto-update-service';
import { saveUpdatePreferences } from '../services/update-settings-control';
import * as soundService from '../services/sound-service';
import { readImageSafe } from '../services/clipboard-guard';
import * as fsp from 'fs/promises';
import * as logSettings from '../services/log-settings';
import { isPreviewEligible } from '../services/preview-eligible';
import { notices } from '../services/one-time-notices';
import { windowKindFor } from '../telemetry/renderer-bridge';
import { ExperimentalSettings, SoundSettings } from '../../shared/types';
import * as annexServer from '../services/annex-server';
import * as experimentalSettings from '../services/experimental-settings';
import * as chatRuntimeSettings from '../services/chat-runtime-settings';
import * as projectStore from '../services/project-store';
import * as agentConfig from '../services/agent-config';
import { stringArg, objectArg, numberArg, booleanArg, arrayArg, withHostListener, withHostSender } from './validation';
import { handle, handleNoArgs, handleWithEvent } from './handle';
import { captureAwakeDispatchersForRestart, getLiveAgentsForUpdate, loadPendingResume, clearPendingResume } from '../services/restart-session-service';
import { applyUpdateRestart, captureAndShutDown, resolveAgentForUpdate } from '../services/update-restart-service';
import { getAppUpdateStatus, onAppUpdateChanged, cancelAppUpdate } from '../services/app-update-request';
import { cancelAppShutdown, runAppShutdown } from '../services/app-shutdown';

import { syncPluginThemes, PluginThemeSummary } from '../services/plugin-theme-store';
import { getActiveThemeDefinition, syncActiveTheme, validateActiveThemeSnapshot, type ActiveThemeSnapshot } from '../services/active-theme-store';
import { appLog } from '../services/log-service';
import { logFailure } from '../services/log-failure';

import { consumePendingProtocolAction } from '../services/protocol-service';
import { flushBeforeExit, tel } from '../telemetry/facade';
import { getLogDir, syncLocalRecording } from '../telemetry/local-control';
import { getDiagNamespaces } from '../telemetry/diag';
import { listLogNamespaces } from '../../shared/log-namespaces';
import { settingsChanged, themeChanged } from '../telemetry/feature-events';
import * as helperRouting from '../services/helper-routing';
import type { HelperRoutingReadOptions, HelperRoutingUpdate, HelperRoutingUpdateResult } from '../../shared/helper-routing';
import { listPopoutWindows } from './window-handlers';
import { usesTitleBarOverlay } from '../window-chrome';
import { OPEN_EXTERNAL_ALLOWED_PROTOCOLS } from '../navigation-guard';
import { getWelcomeTourState, saveWelcomeTourState } from '../services/welcome-tour-state';
import type { WelcomeTourState } from '../../shared/welcome-tour';
import { loadVoiceSession } from '../services/voice-loaders';
import { VOICE_DISPATCHER_FLAG } from '../../shared/voice';
import { isGraduatedFlagOn } from '../../shared/graduated-flags';
import { errorText } from '../../shared/error-text';

const noticeSubscriptions = new WeakSet<Electron.WebContents>();

/**
 * What follows a saved experimental flag, however it was saved (the Settings
 * window, or an approved MCP tool): the Dispatcher follows its flag, voice ends
 * if it or the Dispatcher was turned off, paired-device calls are checked, and
 * open windows show or hide voice. The save is committed by then, so a
 * follow-up that fails is logged, not thrown, and doesn't stop the ones after it.
 */
export async function runExperimentalSettingsFollowUps(): Promise<void> {
  const followUp = async (name: string, run: () => unknown) => {
    try {
      await run();
    } catch (err) {
      // Static and stackless: the thrown value may carry paths or settings.
      tel.exception(Object.assign(new Error('experimental_settings_follow_up_failed'), { stack: undefined }), { origin: 'main', handled: true });
      appLog('core:ipc', 'warn', 'Experimental settings were saved, but a follow-up failed', {
        meta: { followUp: name, errorType: err instanceof Error ? err.name : typeof err },
      });
    }
  };
  // A saved `dispatcher` may have flipped: create it, or stop it (#2535).
  // Loaded on use: the service pulls in the agent system.
  await followUp('dispatcher', async () => (await import('../services/dispatcher/dispatcher-service')).onExperimentalSettingsChanged());
  // Voice ends if its flag or the Dispatcher was turned off, and open windows show or hide it.
  await followUp('voice', async () => (await loadVoiceSession()).onVoiceSettingsChanged());
  // Paired-device calls are checked now too: "Allow calls from paired devices" may have been turned off.
  await followUp('voice-paired', async () => (await import('../services/annex-voice-lifecycle')).recheckAnnexVoice());
  await followUp('voice-flag', () => broadcastToAllWindows(IPC.VOICE.FLAG_CHANGED,
    !experimentalSettings.savedSettingsUnreadable() && isGraduatedFlagOn(experimentalSettings.getSettings(), VOICE_DISPATCHER_FLAG)));
}

const THEME_GRADIENTS_FLAG = 'themeGradients';

/**
 * Tell every window but one that the theme changed. A window that pushed the
 * theme itself is skipped: it already applied it, and re-reading before its own
 * save lands would put the old one back (#5635).
 */
function notifyOtherWindowsThemeChanged(senderId: number): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && win.webContents.id !== senderId) win.webContents.send(IPC.APP.THEME_CHANGED);
  }
}

/** Saves a whole settings object, then reports which settings changed. */
function handleSave<T extends object>(channel: string, save: (settings: T) => Promise<void>, key: Parameters<typeof settingsChanged>[0]): void {
  handle(channel, [objectArg<T>()], async (settings) => {
    await save(settings);
    settingsChanged(key);
  });
}

export function registerAppHandlers(): void {
  handle(IPC.APP.OPEN_EXTERNAL_URL, [stringArg()], (url) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`Invalid URL: ${url}`);
    }
    if (!OPEN_EXTERNAL_ALLOWED_PROTOCOLS.includes(parsed.protocol)) {
      throw new Error(`Blocked protocol "${parsed.protocol}" — only ${OPEN_EXTERNAL_ALLOWED_PROTOCOLS.join(', ')} are allowed`);
    }
    return shell.openExternal(url);
  });

  handleNoArgs(IPC.APP.GET_VERSION, () => app.getVersion());

  handleNoArgs(IPC.APP.IS_PREVIEW_ELIGIBLE, () => isPreviewEligible());

  ipcMain.handle(IPC.APP.TAKE_PENDING_NOTICES, withHostSender((event) => {
    const id = event.sender.id;
    if (!noticeSubscriptions.has(event.sender)) {
      noticeSubscriptions.add(event.sender);
      event.sender.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) notices.pauseWindow(id);
      });
      event.sender.once('destroyed', () => notices.forgetWindow(id));
    }
    return notices.takePendingNotices(id, windowKindFor(event.sender) === 'main');
  }, IPC.APP.TAKE_PENDING_NOTICES));
  handleNoArgs(IPC.APP.GET_CLI_INSTALL_STATUS, () => getCliInstallStatus());
  handleNoArgs(IPC.APP.INSTALL_CLI, () => installCli());
  handleNoArgs(IPC.APP.UNINSTALL_CLI, () => uninstallCli());

  handleNoArgs(IPC.APP.GET_ARCH_INFO, (): ArchInfo => {
    let rosetta = false;
    if (process.platform === 'darwin' && process.arch === 'x64') {
      try {
        const result = execSync('sysctl -n sysctl.proc_translated', { encoding: 'utf8' }).trim();
        rosetta = result === '1';
      } catch {
        // telemetry-exempt: the sysctl key doesn't exist on Intel Macs — not Rosetta
      }
    }
    return { arch: process.arch, platform: process.platform, rosetta };
  });

  handleNoArgs(IPC.APP.GET_NOTIFICATION_SETTINGS, () => notificationService.getSettings());

  handleSave(IPC.APP.SAVE_NOTIFICATION_SETTINGS, (settings: NotificationSettings) => notificationService.saveSettings(settings), 'notifications');

  handle(IPC.APP.SEND_NOTIFICATION,
    [stringArg(), stringArg({ minLength: 0 }), booleanArg(), stringArg({ optional: true }), stringArg({ optional: true }), stringArg({ optional: true })],
    (title, body, silent, agentId, projectId, requestKey) => {
      if (requestKey === undefined) notificationService.sendNotification(title, body, silent, agentId, projectId);
      else notificationService.sendNotification(title, body, silent, agentId, projectId, requestKey);
    });

  handle(IPC.APP.CLOSE_NOTIFICATION, [stringArg(), stringArg()], (agentId, projectId) => {
    notificationService.closeNotification(agentId, projectId);
  });

  // Reply exactly once, including when the sending frame is refused.
  const replyBootTheme = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent, allowed: boolean) => {
    let palette: ReturnType<typeof currentBootTheme> | null = null;
    try {
      if (allowed) palette = currentBootTheme();
    } catch {
      // telemetry-exempt: the document can still use its launch palette or cache.
    }
    (event as Electron.IpcMainEvent).returnValue = palette;
  };
  ipcMain.on(IPC.APP.BOOT_THEME, withHostListener(
    (event) => replyBootTheme(event, true),
    IPC.APP.BOOT_THEME,
    (event) => replyBootTheme(event, false),
  ));

  handleNoArgs(IPC.APP.GET_THEME, () => {
    const { themeId, themeType, paired } = themeService.getSettings();
    // Plugin and custom themes live only in the main window's registry, so a
    // pop-out can't look them up: it gets the full theme the main window synced (#5635).
    const activeTheme = getActiveThemeDefinition(themeId);
    const settings = { themeId, ...(themeType ? { themeType } : {}), ...(paired ? { paired } : {}) };
    const manifestTheme = activeTheme ? undefined : bootThemePackForSelection(themeId);
    return { ...settings, ...(activeTheme && { activeTheme }), ...(manifestTheme && { manifestTheme }) };
  });

  handle(IPC.APP.SAVE_THEME, [objectArg<ThemeSelectionChange>({
    validate: (v, name) => {
      const valid = Object.keys(v).length === 1 && (
        ('themeId' in v && typeof v.themeId === 'string' && v.themeId.length > 0) ||
        ('pairedThemes' in v && typeof v.pairedThemes === 'boolean') ||
        ('pairId' in v && typeof v.pairId === 'string' && v.pairId.length > 0) ||
        ('appearance' in v && THEME_APPEARANCES.includes(v.appearance))
      );
      if (!valid) throw new Error(`${name} must specify one valid theme change`);
    },
  })], async (settings) => {
    if ('themeId' in settings) {
      await themeService.saveSettings(settings);
      themeChanged(resolveThemeReplacement(settings.themeId));
    } else {
      await themeService.changeSelection(settings);
      themeChanged(themeService.getSettings().themeId);
    }
    // Pop-outs re-read the theme on this, as they do after set_theme (#1662).
    broadcastToAllWindows(IPC.APP.THEME_CHANGED);
    annexServer.broadcastThemeChanged();
  });

  // Receive plugin-contributed themes from the renderer so MCP tools can list them
  handle(IPC.APP.SYNC_PLUGIN_THEMES, [arrayArg(objectArg<PluginThemeSummary>({
    validate: (v, name) => {
      if (typeof v.id !== 'string' || !v.id) throw new Error(`${name}.id must be a non-empty string`);
      if (typeof v.name !== 'string' || !v.name) throw new Error(`${name}.name must be a non-empty string`);
      if (v.type !== 'dark' && v.type !== 'light') throw new Error(`${name}.type must be 'dark' or 'light'`);
    },
  }))], (themes) => {
    syncPluginThemes(themes);
    void themeService.rememberThemeType().catch((err) => logFailure('core:theme', 'Could not save the theme type', err));
  });

  // Receive the theme the renderer applied, so Annex can send phones the real
  // colors of plugin and custom themes (main can't resolve those by id).
  handleWithEvent(IPC.APP.SYNC_ACTIVE_THEME, [objectArg<ActiveThemeSnapshot>({
    validate: (theme, name) => {
      try {
        validateActiveThemeSnapshot(theme, name);
      } catch (err) {
        // Only a malformed payload gets here; phones keep the previous theme (#2472).
        logFailure('core:theme', 'Rejected active theme sync', err, { themeId: theme.id });
        throw err;
      }
    },
  })], (event, theme) => {
    const changed = syncActiveTheme(theme);
    // SAVE_THEME broadcasts a newly selected theme; this covers colors that
    // change under the same id (a plugin pack update, a late registration).
    if (changed && theme.id === themeService.getSettings().themeId) {
      annexServer.broadcastThemeChanged();
      // A pop-out that read the theme before this landed fell back to Mocha (or showed the
      // old colors): it reads again. Not the sender, which re-applies nothing new, so
      // the sync can't loop: its repeat is unchanged and stops here (#5635).
      notifyOtherWindowsThemeChanged(event.sender.id);
    }
  });

  // A pop-out can apply its fallback while main is still loading the chosen plugin.
  // (Windows and Linux: window-chrome.ts)
  handleWithEvent(IPC.APP.UPDATE_TITLE_BAR_OVERLAY, [objectArg<{ color: string; symbolColor: string }>({
    validate: (v, name) => {
      if (typeof v.color !== 'string') throw new Error(`${name}.color must be a string`);
      if (typeof v.symbolColor !== 'string') throw new Error(`${name}.symbolColor must be a string`);
    },
  })], (event, colors) => {
    if (!usesTitleBarOverlay(process.platform)) return;
    const popout = listPopoutWindows().find(({ window }) => window.webContents.id === event.sender.id);
    for (const win of popout ? [popout.window] : BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.setTitleBarOverlay({ color: colors.color, symbolColor: colors.symbolColor });
      }
    }
  });

  handleNoArgs(IPC.APP.GET_ORCHESTRATOR_SETTINGS, () => orchestratorSettings.getSettings());

  handle(IPC.APP.SAVE_ORCHESTRATOR_SETTINGS, [objectArg<Partial<orchestratorSettings.OrchestratorSettings>>()], async (settings) => {
    // Merge into existing settings so a partial save (e.g. just `enabled`)
    // never clobbers sibling fields such as `hookServerEnabled`.
    // Refused, with nothing saved, when it would turn off the last installed CLI.
    await orchestratorSettings.updateSettingsChecked(settings, async (id) => (await getProvider(id)?.checkAvailability())?.available === true);
    settingsChanged('orchestrators');
  });

  handle(IPC.APP.SET_ORCHESTRATOR_HOOK_SERVER, [stringArg(), booleanArg()], async (orchestratorId, enabled) => {
    await orchestratorSettings.setHookServerEnabled(orchestratorId, enabled);
    // Strip/re-inject hooks for that orchestrator's running agents.
    await onOrchestratorHookServerChanged(orchestratorId, enabled);
  });

  handleNoArgs(IPC.APP.GET_HEADLESS_SETTINGS, () => headlessSettings.getSettings());

  handleSave(IPC.APP.SAVE_HEADLESS_SETTINGS, (settings: headlessSettings.HeadlessSettings) => headlessSettings.saveSettings(settings), 'headless');

  // Default access for new agents (#2761). The retired free agent permission mode isn't editable any more.
  handleNoArgs(IPC.APP.GET_DEFAULT_ACCESS, () => freeAgentSettings.getDefaultAccess());

  handle(IPC.APP.SET_DEFAULT_ACCESS, [stringArg()], async (level) => {
    if (!isAccessLevel(level)) throw new Error(`level must be one of ${ACCESS_LEVELS.join(', ')}`);
    await freeAgentSettings.setDefaultAccess(level);
    settingsChanged('free_agent');
  });

  handleNoArgs(IPC.APP.GET_ORCHESTRATION_SETTINGS, () => orchestrationSettings.getSettings());

  handle(IPC.APP.GET_HELPER_ROUTING, [objectArg<HelperRoutingReadOptions>({
    optional: true,
    validate: (options, argName) => {
      if (options.refresh !== true || Object.keys(options).length !== 1) throw new Error(`${argName} must be { refresh: true }`);
    },
  })], (options) => helperRouting.readHelperRouting(options));

  handle(IPC.APP.GET_USAGE_SUMMARY, [numberArg({ integer: true, min: 1 }), objectArg<UsageSummaryOptions>({
    optional: true,
    validate: (options, argName) => {
      if (options.refreshQuota !== true || Object.keys(options).length !== 1) throw new Error(`${argName} must be { refreshQuota: true }`);
    },
  })], (days, options) => {
    if (!(USAGE_SUMMARY_DAYS as readonly number[]).includes(days)) throw new Error('days must be 1 or 7');
    // This computer's own page counts its calendar days; paired clients and MCP keep UTC days.
    return readUsageSummary(days as UsageSummaryDays, { ...options, localDays: true });
  });

  registerUsageLedgerHandler();

  handle(IPC.APP.UPDATE_HELPER_ROUTING, [objectArg<HelperRoutingUpdate>()], async (update): Promise<HelperRoutingUpdateResult> => {
    try {
      return { ok: true, settings: await helperRouting.updateHelperPresets(update, { surface: 'ui' }) };
    } catch (err) {
      if (!(err instanceof helperRouting.HelperRoutingError)) throw err;
      // telemetry-exempt: the service records the refusal; the page shows the message.
      return { ok: false, code: err.code, message: err.message, ...(err.settings && { settings: err.settings }) };
    }
  });

  handle(IPC.APP.SAVE_ORCHESTRATION_SETTINGS, [objectArg<orchestrationSettings.OrchestrationSettings>()], async (settings) => {
    await orchestrationSettings.saveSettings(settings);
    settingsChanged('orchestration');
    broadcastToAllWindows(IPC.APP.ORCHESTRATION_SETTINGS_CHANGED, orchestrationSettings.getSettings());
  });

  handleNoArgs(IPC.APP.GET_BADGE_SETTINGS, () => badgeSettings.getSettings());

  handleSave(IPC.APP.SAVE_BADGE_SETTINGS, (settings: BadgeSettings) => badgeSettings.saveSettings(settings), 'badge');

  // Read text from the system clipboard using Electron's native API.
  // Browser clipboard reads can return empty for some macOS pasteboard
  // producers (for example large plain-text copies from TextEdit), so expose
  // Electron's native text reader as a fallback for terminal paste.
  handleNoArgs(IPC.APP.READ_CLIPBOARD_TEXT, () => clipboard.readText());

  // Read image from the system clipboard using Electron's native API.
  // navigator.clipboard.read() is unreliable for images in Electron,
  // so we use the main-process clipboard module directly.
  // Wrapped via clipboard-guard to skip reads after macOS wake-from-sleep
  // (the pasteboard daemon can block for 25s+ causing a full UI hang).
  handleNoArgs(IPC.APP.READ_CLIPBOARD_IMAGE, () => readImageSafe());

  handle(IPC.APP.SET_DOCK_BADGE, [numberArg({ integer: true, min: 0 })], (count) => {
    if (process.platform === 'darwin') {
      app.dock.setBadge(count > 0 ? String(count) : '');
    } else if (process.platform === 'win32') {
      const icon = count > 0 ? nativeImage.createFromPath(app.getPath('exe')) : null;
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.setOverlayIcon(icon, String(count));
        }
      }
    } else {
      app.setBadgeCount(count);
    }
  });

  // --- Welcome tour (#2814): its own state, never a setting ---
  handleNoArgs(IPC.APP.GET_WELCOME_TOUR, () => getWelcomeTourState());
  handle(IPC.APP.SAVE_WELCOME_TOUR, [objectArg<WelcomeTourState>()], async (state) => saveWelcomeTourState(state));

  // --- Auto-update ---
  handleNoArgs(IPC.APP.GET_UPDATE_SETTINGS, () => autoUpdateService.getSettings());

  handle(IPC.APP.SAVE_UPDATE_SETTINGS, [objectArg<Record<string, unknown>>()], async (settings) => {
    // Only the fields the window owns, merged over the saved file (#4140).
    await saveUpdatePreferences(settings);
  });

  handleNoArgs(IPC.APP.CHECK_FOR_UPDATES, () => autoUpdateService.checkForUpdates(true));

  handleNoArgs(IPC.APP.GET_UPDATE_STATUS, () => autoUpdateService.getStatus());
  handleNoArgs(IPC.APP.GET_APP_UPDATE_REQUEST, () => getAppUpdateStatus().request);
  handle(IPC.APP.CANCEL_APP_UPDATE_REQUEST, [stringArg()], (requestId) => cancelAppUpdate(requestId));
  onAppUpdateChanged(() => broadcastToAllWindows(IPC.APP.APP_UPDATE_REQUEST_CHANGED, getAppUpdateStatus().request));

  handleNoArgs(IPC.APP.GET_PENDING_RELEASE_NOTES, async () => autoUpdateService.getPendingReleaseNotes());

  handleNoArgs(IPC.APP.CLEAR_PENDING_RELEASE_NOTES, async () => autoUpdateService.clearPendingReleaseNotes());

  handleNoArgs(IPC.APP.GET_VERSION_HISTORY, () => autoUpdateService.getVersionHistory());

  // --- Logging ---
  handleNoArgs(IPC.LOG.GET_LOG_SETTINGS, () => logSettings.getSettings());

  handle(IPC.LOG.SAVE_LOG_SETTINGS, [objectArg<LoggingSettings>()], async (settings) => {
    await logSettings.saveSettings(settings);
    await syncLocalRecording();
    settingsChanged('logging');
  });

  handleNoArgs(IPC.LOG.GET_LOG_NAMESPACES, () => {
    // Known namespaces plus those written through diag this run (#2312).
    return listLogNamespaces(getDiagNamespaces());
  });

  handleNoArgs(IPC.LOG.GET_LOG_PATH, async () => {
    const dir = getLogDir();
    try {
      // So Settings can show the folder before the recorder has written to it.
      await fsp.mkdir(dir, { recursive: true });
    } catch {
      // telemetry-exempt: the path is still right; showing it in the folder may fail
    }
    return dir;
  });

  // --- Notification sound switches ---
  handleNoArgs(IPC.APP.GET_SOUND_SETTINGS, () => soundService.getSettings());

  handleSave(IPC.APP.SAVE_SOUND_SETTINGS, (settings: SoundSettings) => soundService.saveSettings(settings), 'sound');

  // --- App Restart ---
  // One restart at a time: another click or a remote retry joins it (#5641).
  let restarting: Promise<void> | null = null;
  const restartApp = (): Promise<void> => {
    restarting ??= (async () => {
      try {
        // Before the shutdown stops them: the Dispatchers awake now wake again after the relaunch (#5641).
        await captureAwakeDispatchersForRestart().catch((err) => {
          appLog('core:shutdown', 'error', `Failed to record the awake Dispatchers: ${errorText(err)}`);
        });
        await runAppShutdown('restart');
        await flushBeforeExit();
        try {
          app.relaunch();
        } catch (err) {
          // No relaunch: the app stays, so accept launches again, as a failed update apply does.
          // Nothing should resume from this record at a later start.
          cancelAppShutdown();
          await clearPendingResume();
          throw err;
        }
        app.exit(0);
      } finally {
        restarting = null;
      }
    })();
    return restarting;
  };
  setRemoteAppRestartHost(restartApp);
  ipcMain.handle(IPC.APP.RESTART, withHostSender(restartApp, IPC.APP.RESTART));

  // --- Experimental Settings ---
  handleNoArgs(IPC.APP.GET_EXPERIMENTAL_SETTINGS, () => experimentalSettings.getSettingsForRenderer());

  handleNoArgs(IPC.APP.IS_CHAT_TIP_READ_UNCERTAIN, () => experimentalSettings.savedSettingsUnreadable() || experimentalSettings.isChatTipExperimentalReadUncertain() ||
    projectStore.isChatTipProjectReadUncertain() ||
    agentConfig.isChatTipAgentReadUncertain() || chatRuntimeSettings.isChatTipRuntimeReadUncertain());

  handleNoArgs(IPC.APP.IS_EXPERIMENTAL_SETTINGS_UNREADABLE, () => experimentalSettings.savedSettingsUnreadable());

  handle(IPC.APP.SET_THEME_GRADIENTS, [booleanArg()], async (on) => {
    await experimentalSettings.setStoredFlag(THEME_GRADIENTS_FLAG, on);
    settingsChanged('experimental');
    broadcastToAllWindows(IPC.APP.THEME_CHANGED);
    annexServer.broadcastThemeChanged();
  });

  handle(IPC.APP.SAVE_EXPERIMENTAL_SETTINGS, [objectArg<ExperimentalSettings>()], async (settings) => {
    // Generic maps can predate a Display or Annex write. Only the dedicated gradient action edits that flag.
    await experimentalSettings.saveSettings(settings, { preserveThemeGradients: true });
    settingsChanged('experimental');
    // The save is committed: a follow-up that fails is logged, not thrown.
    await runExperimentalSettingsFollowUps();
  });

  // --- Session resume on update ---

  handleNoArgs(IPC.APP.GET_LIVE_AGENTS_FOR_UPDATE, () => {
    // Pending work counts, as in the remote restart's check (#4703): a chat whose CLI took a
    // message but hasn't started the turn reads idle, and Restart would cut that message off.
    return getLiveAgentsForUpdate({ includePendingWork: true });
  });

  handleNoArgs(IPC.APP.GET_PENDING_RESUMES, async () => {
    // Read-once: load the state, then clear the file so it won't be
    // re-read on a subsequent call or crash-restart loop.
    const state = await loadPendingResume();
    if (state) {
      await clearPendingResume();
    }
    return state;
  });

  // Renderer pulls any protocol action queued before it was ready (cold start
  // via a clubhouse:// link). Read-once: consuming clears the queue.
  handleNoArgs(IPC.APP.GET_PENDING_PROTOCOL_ACTION, () => consumePendingProtocolAction());

  handle(IPC.APP.RESOLVE_WORKING_AGENT, [stringArg(), stringArg()], async (agentId, action) => {
    if (action !== 'interrupt' && action !== 'kill') throw new Error('Invalid update gate action');
    return resolveAgentForUpdate(agentId, action);
  });

  handle(IPC.APP.CONFIRM_UPDATE_RESTART, [objectArg<{ agentNames: Record<string, string>; agentMeta?: Record<string, unknown> }>()], (data) => applyUpdateRestart(data));

  // Dev-only: simulate update restart to test session resume flow.
  // Guarded by app.isPackaged — this handler is a no-op in production builds.
  if (!app.isPackaged) {
    handle(IPC.APP.DEV_SIMULATE_UPDATE_RESTART, [objectArg<{ agentNames: Record<string, string>; agentMeta?: Record<string, unknown> }>()], async (data) => {
      // In dev mode, app.relaunch() + app.exit() kills the Forge dev server.
      // Instead, run the same shutdown and reload the renderer window: this
      // simulates the restart without killing the parent process.
      await captureAndShutDown(data);
      cancelAppShutdown();

      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.reload();
      }
    });
  }
}
