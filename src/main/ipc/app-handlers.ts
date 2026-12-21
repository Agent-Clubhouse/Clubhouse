import { setRemoteAppRestartHost } from '../services/remote-app-settings-host';
import { readUsageSummary } from '../services/usage-summary';
import { USAGE_SUMMARY_DAYS, type UsageSummaryDays, type UsageSummaryOptions } from '../../shared/usage-summary';
import { execSync } from 'child_process';
import { ACCESS_LEVELS, isAccessLevel } from '../../shared/agent-access';
import { app, BrowserWindow, clipboard, ipcMain, nativeImage, shell } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { ArchInfo, BadgeSettings, LoggingSettings, NotificationSettings, ThemeId } from '../../shared/types';
import { getCliInstallStatus, installCli, uninstallCli } from '../services/cli-install';
import * as notificationService from '../services/notification-service';
import * as themeService from '../services/theme-service';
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
import * as sessionSettings from '../services/session-settings';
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
import { stringArg, objectArg, numberArg, booleanArg, arrayArg, withHostSender, withHostValidatedArgs } from './validation';
import { captureAwakeDispatchersForRestart, getLiveAgentsForUpdate, loadPendingResume, clearPendingResume } from '../services/restart-session-service';
import { applyUpdateRestart, captureAndShutDown, resolveAgentForUpdate } from '../services/update-restart-service';
import { getAppUpdateStatus, onAppUpdateChanged, cancelAppUpdate } from '../services/app-update-request';
import { cancelAppShutdown, runAppShutdown } from '../services/app-shutdown';

import { syncPluginThemes, PluginThemeSummary } from '../services/plugin-theme-store';
import { getActiveThemeDefinition, syncActiveTheme, validateActiveThemeSnapshot, type ActiveThemeSnapshot } from '../services/active-theme-store';
import { appLog } from '../services/log-service';

import { consumePendingProtocolAction } from '../services/protocol-service';
import { flushBeforeExit } from '../telemetry/facade';
import { getLogDir, syncLocalRecording } from '../telemetry/local-control';
import { getDiagNamespaces } from '../telemetry/diag';
import { listLogNamespaces } from '../../shared/log-namespaces';
import { settingsChanged, themeChanged } from '../telemetry/feature-events';
import * as helperRouting from '../services/helper-routing';
import type { HelperRoutingReadOptions, HelperRoutingUpdate, HelperRoutingUpdateResult } from '../../shared/helper-routing';
import { newChromeEnabled, usesTitleBarOverlay } from '../window-chrome';
import { OPEN_EXTERNAL_ALLOWED_PROTOCOLS } from '../navigation-guard';
import { getWelcomeTourState, saveWelcomeTourState } from '../services/welcome-tour-state';
import type { WelcomeTourState } from '../../shared/welcome-tour';
import { loadGroupService, loadVoiceSession } from '../services/voice-loaders';
import { VOICE_DISPATCHER_FLAG } from '../../shared/voice';
import { isGraduatedFlagOn } from '../../shared/graduated-flags';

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
  // A group call ends if voice or group calls were turned off (a no-op when no group call was ever made).
  await followUp('voice-group', async () => (await loadGroupService()).onGroupCallSettingsChanged());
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

export function registerAppHandlers(): void {
  ipcMain.handle(IPC.APP.OPEN_EXTERNAL_URL, withHostValidatedArgs(
    [stringArg()],
    (_event, url) => {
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
    }, IPC.APP.OPEN_EXTERNAL_URL,
  ));

  ipcMain.handle(IPC.APP.GET_VERSION, withHostSender(() => {
    return app.getVersion();
  }, IPC.APP.GET_VERSION));

  ipcMain.handle(IPC.APP.IS_PREVIEW_ELIGIBLE, withHostSender(() => {
    return isPreviewEligible();
  }, IPC.APP.IS_PREVIEW_ELIGIBLE));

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
  ipcMain.handle(IPC.APP.GET_CLI_INSTALL_STATUS, withHostSender(() => getCliInstallStatus(), IPC.APP.GET_CLI_INSTALL_STATUS));
  ipcMain.handle(IPC.APP.INSTALL_CLI, withHostSender(() => installCli(), IPC.APP.INSTALL_CLI));
  ipcMain.handle(IPC.APP.UNINSTALL_CLI, withHostSender(() => uninstallCli(), IPC.APP.UNINSTALL_CLI));

  ipcMain.handle(IPC.APP.GET_ARCH_INFO, withHostSender((): ArchInfo => {
    let rosetta = false;
    if (process.platform === 'darwin' && process.arch === 'x64') {
      try {
        const result = execSync('sysctl -n sysctl.proc_translated', { encoding: 'utf8' }).trim();
        rosetta = result === '1';
      } catch {
        // sysctl key doesn't exist on Intel Macs — not Rosetta
      }
    }
    return { arch: process.arch, platform: process.platform, rosetta };
  }, IPC.APP.GET_ARCH_INFO));

  ipcMain.handle(IPC.APP.GET_NOTIFICATION_SETTINGS, withHostSender(() => {
    return notificationService.getSettings();
  }, IPC.APP.GET_NOTIFICATION_SETTINGS));

  ipcMain.handle(IPC.APP.SAVE_NOTIFICATION_SETTINGS, withHostValidatedArgs(
    [objectArg<NotificationSettings>()],
    async (_event, settings) => {
      await notificationService.saveSettings(settings);
      settingsChanged('notifications');
    }, IPC.APP.SAVE_NOTIFICATION_SETTINGS,
  ));

  ipcMain.handle(IPC.APP.SEND_NOTIFICATION, withHostValidatedArgs(
    [stringArg(), stringArg({ minLength: 0 }), booleanArg(), stringArg({ optional: true }), stringArg({ optional: true }), stringArg({ optional: true })],
    (_event, title, body, silent, agentId, projectId, requestKey) => {
      if (requestKey === undefined) notificationService.sendNotification(title, body, silent, agentId, projectId);
      else notificationService.sendNotification(title, body, silent, agentId, projectId, requestKey);
    }, IPC.APP.SEND_NOTIFICATION,
  ));

  ipcMain.handle(IPC.APP.CLOSE_NOTIFICATION, withHostValidatedArgs(
    [stringArg(), stringArg()],
    (_event, agentId, projectId) => {
      notificationService.closeNotification(agentId, projectId);
    }, IPC.APP.CLOSE_NOTIFICATION,
  ));

  ipcMain.handle(IPC.APP.GET_THEME, withHostSender(() => {
    const settings = themeService.getSettings();
    // Plugin and custom themes live only in the main window's registry, so a
    // pop-out can't look them up: it gets the full theme the main window synced (#5635).
    const activeTheme = getActiveThemeDefinition(settings.themeId);
    return activeTheme ? { ...settings, activeTheme } : settings;
  }, IPC.APP.GET_THEME));

  ipcMain.handle(IPC.APP.SAVE_THEME, withHostValidatedArgs(
    [objectArg<{ themeId: ThemeId }>({
      validate: (v, name) => {
        if (typeof v.themeId !== 'string' || !v.themeId) throw new Error(`${name}.themeId must be a non-empty string`);
      },
    })],
    async (_event, settings) => {
      await themeService.saveSettings(settings);
      themeChanged(settings.themeId);
      // Pop-outs re-read the theme on this, as they do after set_theme (#1662).
      broadcastToAllWindows(IPC.APP.THEME_CHANGED);
      annexServer.broadcastThemeChanged();
    }, IPC.APP.SAVE_THEME,
  ));

  // Receive plugin-contributed themes from the renderer so MCP tools can list them
  ipcMain.handle(IPC.APP.SYNC_PLUGIN_THEMES, withHostValidatedArgs(
    [arrayArg(objectArg<PluginThemeSummary>({
      validate: (v, name) => {
        if (typeof v.id !== 'string' || !v.id) throw new Error(`${name}.id must be a non-empty string`);
        if (typeof v.name !== 'string' || !v.name) throw new Error(`${name}.name must be a non-empty string`);
        if (v.type !== 'dark' && v.type !== 'light') throw new Error(`${name}.type must be 'dark' or 'light'`);
      },
    }))],
    (_event, themes) => {
      syncPluginThemes(themes);
    }, IPC.APP.SYNC_PLUGIN_THEMES,
  ));

  // Receive the theme the renderer applied, so Annex can send phones the real
  // colors of plugin and custom themes (main can't resolve those by id).
  ipcMain.handle(IPC.APP.SYNC_ACTIVE_THEME, withHostValidatedArgs(
    [objectArg<ActiveThemeSnapshot>({
      validate: (theme, name) => {
        try {
          validateActiveThemeSnapshot(theme, name);
        } catch (err) {
          // Only a malformed payload gets here; phones keep the previous theme (#2472).
          appLog('core:theme', 'warn', 'Rejected active theme sync', {
            meta: { themeId: theme.id, error: err instanceof Error ? err.message : String(err) },
          });
          throw err;
        }
      },
    })],
    (event, theme) => {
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
    }, IPC.APP.SYNC_ACTIVE_THEME,
  ));

  // Update the title bar overlay colors on ALL windows when the theme changes
  // (Windows, and Linux in the new layout: window-chrome.ts)
  ipcMain.handle(IPC.APP.UPDATE_TITLE_BAR_OVERLAY, withHostValidatedArgs(
    [objectArg<{ color: string; symbolColor: string }>({
      validate: (v, name) => {
        if (typeof v.color !== 'string') throw new Error(`${name}.color must be a string`);
        if (typeof v.symbolColor !== 'string') throw new Error(`${name}.symbolColor must be a string`);
      },
    })],
    (_event, colors) => {
      if (!usesTitleBarOverlay(process.platform, newChromeEnabled())) return;
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.setTitleBarOverlay({
            color: colors.color,
            symbolColor: colors.symbolColor,
          });
        }
      }
    }, IPC.APP.UPDATE_TITLE_BAR_OVERLAY,
  ));

  ipcMain.handle(IPC.APP.GET_ORCHESTRATOR_SETTINGS, withHostSender(() => {
    return orchestratorSettings.getSettings();
  }, IPC.APP.GET_ORCHESTRATOR_SETTINGS));

  ipcMain.handle(IPC.APP.SAVE_ORCHESTRATOR_SETTINGS, withHostValidatedArgs(
    [objectArg<Partial<orchestratorSettings.OrchestratorSettings>>()],
    async (_event, settings) => {
      // Merge into existing settings so a partial save (e.g. just `enabled`)
      // never clobbers sibling fields such as `hookServerEnabled`.
      // Refused, with nothing saved, when it would turn off the last installed CLI.
      await orchestratorSettings.updateSettingsChecked(settings, async (id) => (await getProvider(id)?.checkAvailability())?.available === true);
      settingsChanged('orchestrators');
    }, IPC.APP.SAVE_ORCHESTRATOR_SETTINGS,
  ));

  ipcMain.handle(IPC.APP.SET_ORCHESTRATOR_HOOK_SERVER, withHostValidatedArgs(
    [stringArg(), booleanArg()],
    async (_event, orchestratorId, enabled) => {
      await orchestratorSettings.setHookServerEnabled(orchestratorId, enabled);
      // Strip/re-inject hooks for that orchestrator's running agents.
      await onOrchestratorHookServerChanged(orchestratorId, enabled);
    }, IPC.APP.SET_ORCHESTRATOR_HOOK_SERVER,
  ));

  ipcMain.handle(IPC.APP.GET_HEADLESS_SETTINGS, withHostSender(() => {
    return headlessSettings.getSettings();
  }, IPC.APP.GET_HEADLESS_SETTINGS));

  ipcMain.handle(IPC.APP.SAVE_HEADLESS_SETTINGS, withHostValidatedArgs(
    [objectArg<headlessSettings.HeadlessSettings>()],
    async (_event, settings) => {
      await headlessSettings.saveSettings(settings);
      settingsChanged('headless');
    }, IPC.APP.SAVE_HEADLESS_SETTINGS,
  ));

  // Default access for new agents (#2761). The retired free agent permission mode isn't editable any more.
  ipcMain.handle(IPC.APP.GET_DEFAULT_ACCESS, withHostSender(() => {
    return freeAgentSettings.getDefaultAccess();
  }, IPC.APP.GET_DEFAULT_ACCESS));

  ipcMain.handle(IPC.APP.SET_DEFAULT_ACCESS, withHostValidatedArgs(
    [stringArg()],
    async (_event, level) => {
      if (!isAccessLevel(level)) throw new Error(`level must be one of ${ACCESS_LEVELS.join(', ')}`);
      await freeAgentSettings.setDefaultAccess(level);
      settingsChanged('free_agent');
    }, IPC.APP.SET_DEFAULT_ACCESS,
  ));

  ipcMain.handle(IPC.APP.GET_ORCHESTRATION_SETTINGS, withHostSender(() => {
    return orchestrationSettings.getSettings();
  }, IPC.APP.GET_ORCHESTRATION_SETTINGS));

  ipcMain.handle(IPC.APP.GET_HELPER_ROUTING, withHostValidatedArgs(
    [objectArg<HelperRoutingReadOptions>({
      optional: true,
      validate: (options, argName) => {
        if (options.refresh !== true || Object.keys(options).length !== 1) throw new Error(`${argName} must be { refresh: true }`);
      },
    })],
    (_event, options) => helperRouting.readHelperRouting(options), IPC.APP.GET_HELPER_ROUTING,
  ));

  ipcMain.handle(IPC.APP.GET_USAGE_SUMMARY, withHostValidatedArgs(
    [numberArg({ integer: true, min: 1 }), objectArg<UsageSummaryOptions>({
      optional: true,
      validate: (options, argName) => {
        if (options.refreshQuota !== true || Object.keys(options).length !== 1) throw new Error(`${argName} must be { refreshQuota: true }`);
      },
    })],
    (_event, days, options) => {
      if (!(USAGE_SUMMARY_DAYS as readonly number[]).includes(days)) throw new Error('days must be 1 or 7');
      return readUsageSummary(days as UsageSummaryDays, options);
    }, IPC.APP.GET_USAGE_SUMMARY,
  ));

  ipcMain.handle(IPC.APP.UPDATE_HELPER_ROUTING, withHostValidatedArgs(
    [objectArg<HelperRoutingUpdate>()],
    async (_event, update): Promise<HelperRoutingUpdateResult> => {
      try {
        return { ok: true, settings: await helperRouting.updateHelperPresets(update, { surface: 'ui' }) };
      } catch (err) {
        if (!(err instanceof helperRouting.HelperRoutingError)) throw err;
        // telemetry-exempt: the service records the refusal; the page shows the message.
        return { ok: false, code: err.code, message: err.message, ...(err.settings && { settings: err.settings }) };
      }
    }, IPC.APP.UPDATE_HELPER_ROUTING,
  ));

  ipcMain.handle(IPC.APP.SAVE_ORCHESTRATION_SETTINGS, withHostValidatedArgs(
    [objectArg<orchestrationSettings.OrchestrationSettings>()],
    async (_event, settings) => {
      await orchestrationSettings.saveSettings(settings);
      settingsChanged('orchestration');
      broadcastToAllWindows(IPC.APP.ORCHESTRATION_SETTINGS_CHANGED, orchestrationSettings.getSettings());
    }, IPC.APP.SAVE_ORCHESTRATION_SETTINGS,
  ));

  ipcMain.handle(IPC.APP.GET_BADGE_SETTINGS, withHostSender(() => {
    return badgeSettings.getSettings();
  }, IPC.APP.GET_BADGE_SETTINGS));

  ipcMain.handle(IPC.APP.SAVE_BADGE_SETTINGS, withHostValidatedArgs(
    [objectArg<BadgeSettings>()],
    async (_event, settings) => {
      await badgeSettings.saveSettings(settings);
      settingsChanged('badge');
    }, IPC.APP.SAVE_BADGE_SETTINGS,
  ));

  // Read text from the system clipboard using Electron's native API.
  // Browser clipboard reads can return empty for some macOS pasteboard
  // producers (for example large plain-text copies from TextEdit), so expose
  // Electron's native text reader as a fallback for terminal paste.
  ipcMain.handle(IPC.APP.READ_CLIPBOARD_TEXT, withHostSender(() => clipboard.readText(), IPC.APP.READ_CLIPBOARD_TEXT));

  // Read image from the system clipboard using Electron's native API.
  // navigator.clipboard.read() is unreliable for images in Electron,
  // so we use the main-process clipboard module directly.
  // Wrapped via clipboard-guard to skip reads after macOS wake-from-sleep
  // (the pasteboard daemon can block for 25s+ causing a full UI hang).
  ipcMain.handle(IPC.APP.READ_CLIPBOARD_IMAGE, withHostSender(() => readImageSafe(), IPC.APP.READ_CLIPBOARD_IMAGE));

  ipcMain.handle(IPC.APP.SET_DOCK_BADGE, withHostValidatedArgs(
    [numberArg({ integer: true, min: 0 })],
    (_event, count) => {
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
    }, IPC.APP.SET_DOCK_BADGE,
  ));

  // --- Welcome tour (#2814): its own state, never a setting ---
  ipcMain.handle(IPC.APP.GET_WELCOME_TOUR, withHostSender(() => getWelcomeTourState(), IPC.APP.GET_WELCOME_TOUR));
  ipcMain.handle(IPC.APP.SAVE_WELCOME_TOUR, withHostValidatedArgs(
    [objectArg<WelcomeTourState>()],
    async (_event, state) => saveWelcomeTourState(state), IPC.APP.SAVE_WELCOME_TOUR,
  ));

  // --- Auto-update ---
  ipcMain.handle(IPC.APP.GET_UPDATE_SETTINGS, withHostSender(() => {
    return autoUpdateService.getSettings();
  }, IPC.APP.GET_UPDATE_SETTINGS));

  ipcMain.handle(IPC.APP.SAVE_UPDATE_SETTINGS, withHostValidatedArgs(
    [objectArg<Record<string, unknown>>()],
    async (_event, settings) => {
      // Only the fields the window owns, merged over the saved file (#4140).
      await saveUpdatePreferences(settings);
    }, IPC.APP.SAVE_UPDATE_SETTINGS,
  ));

  ipcMain.handle(IPC.APP.CHECK_FOR_UPDATES, withHostSender(() => {
    return autoUpdateService.checkForUpdates(true);
  }, IPC.APP.CHECK_FOR_UPDATES));

  ipcMain.handle(IPC.APP.GET_UPDATE_STATUS, withHostSender(() => {
    return autoUpdateService.getStatus();
  }, IPC.APP.GET_UPDATE_STATUS));
  ipcMain.handle(IPC.APP.GET_APP_UPDATE_REQUEST, withHostSender(() => getAppUpdateStatus().request, IPC.APP.GET_APP_UPDATE_REQUEST));
  ipcMain.handle(IPC.APP.CANCEL_APP_UPDATE_REQUEST, withHostValidatedArgs([stringArg()], (_event, requestId) => cancelAppUpdate(requestId), IPC.APP.CANCEL_APP_UPDATE_REQUEST));
  onAppUpdateChanged(() => broadcastToAllWindows(IPC.APP.APP_UPDATE_REQUEST_CHANGED, getAppUpdateStatus().request));

  ipcMain.handle(IPC.APP.APPLY_UPDATE, withHostSender(() => applyUpdateRestart(), IPC.APP.APPLY_UPDATE));

  ipcMain.handle(IPC.APP.GET_PENDING_RELEASE_NOTES, withHostSender(async () => {
    return autoUpdateService.getPendingReleaseNotes();
  }, IPC.APP.GET_PENDING_RELEASE_NOTES));

  ipcMain.handle(IPC.APP.CLEAR_PENDING_RELEASE_NOTES, withHostSender(async () => {
    return autoUpdateService.clearPendingReleaseNotes();
  }, IPC.APP.CLEAR_PENDING_RELEASE_NOTES));

  ipcMain.handle(IPC.APP.GET_VERSION_HISTORY, withHostSender(() => {
    return autoUpdateService.getVersionHistory();
  }, IPC.APP.GET_VERSION_HISTORY));

  // --- Logging ---
  ipcMain.handle(IPC.LOG.GET_LOG_SETTINGS, withHostSender(() => {
    return logSettings.getSettings();
  }, IPC.LOG.GET_LOG_SETTINGS));

  ipcMain.handle(IPC.LOG.SAVE_LOG_SETTINGS, withHostValidatedArgs(
    [objectArg<LoggingSettings>()],
    async (_event, settings) => {
      await logSettings.saveSettings(settings);
      await syncLocalRecording();
      settingsChanged('logging');
    }, IPC.LOG.SAVE_LOG_SETTINGS,
  ));

  ipcMain.handle(IPC.LOG.GET_LOG_NAMESPACES, withHostSender(() => {
    // Known namespaces plus those written through diag this run (#2312).
    return listLogNamespaces(getDiagNamespaces());
  }, IPC.LOG.GET_LOG_NAMESPACES));

  ipcMain.handle(IPC.LOG.GET_LOG_PATH, withHostSender(async () => {
    const dir = getLogDir();
    try {
      // So Settings can show the folder before the recorder has written to it.
      await fsp.mkdir(dir, { recursive: true });
    } catch {
      // telemetry-exempt: the path is still right; showing it in the folder may fail
    }
    return dir;
  }, IPC.LOG.GET_LOG_PATH));

  // --- Notification sound switches ---
  ipcMain.handle(IPC.APP.GET_SOUND_SETTINGS, withHostSender(() => {
    return soundService.getSettings();
  }, IPC.APP.GET_SOUND_SETTINGS));

  ipcMain.handle(IPC.APP.SAVE_SOUND_SETTINGS, withHostValidatedArgs(
    [objectArg<SoundSettings>()],
    async (_event, settings) => {
      await soundService.saveSettings(settings);
      settingsChanged('sound');
    }, IPC.APP.SAVE_SOUND_SETTINGS,
  ));

  // --- Session Settings ---
  ipcMain.handle(IPC.APP.GET_SESSION_SETTINGS, withHostSender(() => {
    return sessionSettings.getSettings();
  }, IPC.APP.GET_SESSION_SETTINGS));

  ipcMain.handle(IPC.APP.SAVE_SESSION_SETTINGS, withHostValidatedArgs(
    [objectArg<sessionSettings.SessionSettings>()],
    async (_event, settings) => {
      await sessionSettings.saveSettings(settings);
      settingsChanged('session');
    }, IPC.APP.SAVE_SESSION_SETTINGS,
  ));

  // --- App Restart ---
  // One restart at a time: another click or a remote retry joins it (#5641).
  let restarting: Promise<void> | null = null;
  const restartApp = (): Promise<void> => {
    restarting ??= (async () => {
      try {
        // Before the shutdown stops them: the Dispatchers awake now wake again after the relaunch (#5641).
        await captureAwakeDispatchersForRestart().catch((err) => {
          appLog('core:shutdown', 'error', `Failed to record the awake Dispatchers: ${err instanceof Error ? err.message : String(err)}`);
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
  ipcMain.handle(IPC.APP.GET_EXPERIMENTAL_SETTINGS, withHostSender(() => {
    return experimentalSettings.getSettingsForRenderer();
  }, IPC.APP.GET_EXPERIMENTAL_SETTINGS));

  ipcMain.handle(IPC.APP.IS_CHAT_TIP_READ_UNCERTAIN, withHostSender(() =>
    experimentalSettings.savedSettingsUnreadable() || experimentalSettings.isChatTipExperimentalReadUncertain() ||
    projectStore.isChatTipProjectReadUncertain() ||
    agentConfig.isChatTipAgentReadUncertain() || chatRuntimeSettings.isChatTipRuntimeReadUncertain(), IPC.APP.IS_CHAT_TIP_READ_UNCERTAIN));

  ipcMain.handle(IPC.APP.IS_EXPERIMENTAL_SETTINGS_UNREADABLE, withHostSender(() => experimentalSettings.savedSettingsUnreadable(), IPC.APP.IS_EXPERIMENTAL_SETTINGS_UNREADABLE));

  ipcMain.handle(IPC.APP.SAVE_EXPERIMENTAL_SETTINGS, withHostValidatedArgs(
    [objectArg<ExperimentalSettings>()],
    async (_event, settings) => {
      const gradientsWereOn = isGraduatedFlagOn(experimentalSettings.getSettings(), THEME_GRADIENTS_FLAG);
      await experimentalSettings.saveSettings(settings);
      settingsChanged('experimental');
      // Windows that apply themes themselves read the flag again, so open pop-outs follow
      // "Theme gradients & fonts". Sent after the save commits, so none reads the old value (#5635).
      if (isGraduatedFlagOn(experimentalSettings.getSettings(), THEME_GRADIENTS_FLAG) !== gradientsWereOn) {
        broadcastToAllWindows(IPC.APP.THEME_CHANGED);
      }
      // The save is committed: a follow-up that fails is logged, not thrown.
      await runExperimentalSettingsFollowUps();
    }, IPC.APP.SAVE_EXPERIMENTAL_SETTINGS,
  ));

  // --- Session resume on update ---

  ipcMain.handle(IPC.APP.GET_LIVE_AGENTS_FOR_UPDATE, withHostSender(() => {
    // Pending work counts, as in the remote restart's check (#4703): a chat whose CLI took a
    // message but hasn't started the turn reads idle, and Restart would cut that message off.
    return getLiveAgentsForUpdate({ includePendingWork: true });
  }, IPC.APP.GET_LIVE_AGENTS_FOR_UPDATE));

  ipcMain.handle(IPC.APP.GET_PENDING_RESUMES, withHostSender(async () => {
    // Read-once: load the state, then clear the file so it won't be
    // re-read on a subsequent call or crash-restart loop.
    const state = await loadPendingResume();
    if (state) {
      await clearPendingResume();
    }
    return state;
  }, IPC.APP.GET_PENDING_RESUMES));

  // Renderer pulls any protocol action queued before it was ready (cold start
  // via a clubhouse:// link). Read-once: consuming clears the queue.
  ipcMain.handle(IPC.APP.GET_PENDING_PROTOCOL_ACTION, withHostSender(() => {
    return consumePendingProtocolAction();
  }, IPC.APP.GET_PENDING_PROTOCOL_ACTION));

  ipcMain.handle(IPC.APP.RESOLVE_WORKING_AGENT, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, agentId, action) => {
      if (action !== 'interrupt' && action !== 'kill') throw new Error('Invalid update gate action');
      return resolveAgentForUpdate(agentId, action);
    }, IPC.APP.RESOLVE_WORKING_AGENT,
  ));

  ipcMain.handle(IPC.APP.CONFIRM_UPDATE_RESTART, withHostValidatedArgs(
    [objectArg<{ agentNames: Record<string, string>; agentMeta?: Record<string, unknown> }>()],
    (_event, data) => applyUpdateRestart(data), IPC.APP.CONFIRM_UPDATE_RESTART,
  ));

  // Dev-only: simulate update restart to test session resume flow.
  // Guarded by app.isPackaged — this handler is a no-op in production builds.
  if (!app.isPackaged) {
    ipcMain.handle(IPC.APP.DEV_SIMULATE_UPDATE_RESTART, withHostValidatedArgs(
      [objectArg<{ agentNames: Record<string, string>; agentMeta?: Record<string, unknown> }>()],
      async (_event, data) => {
        // In dev mode, app.relaunch() + app.exit() kills the Forge dev server.
        // Instead, run the same shutdown and reload the renderer window: this
        // simulates the restart without killing the parent process.
        await captureAndShutDown(data);
        cancelAppShutdown();

        for (const win of BrowserWindow.getAllWindows()) {
          win.webContents.reload();
        }
      }, IPC.APP.DEV_SIMULATE_UPDATE_RESTART,
    ));
  }
}
