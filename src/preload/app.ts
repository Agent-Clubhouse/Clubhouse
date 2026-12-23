import type { UsageSummary, UsageSummaryDays, UsageSummaryOptions } from '../shared/usage-summary';
import type { HelperRoutingReadOptions, HelperRoutingSettings, HelperRoutingUpdate, HelperRoutingUpdateResult } from '../shared/helper-routing';
import type { AccessLevel } from '../shared/agent-access';
import type { AppUpdateRequest } from '../shared/app-update';
import type { WelcomeTourState } from '../shared/welcome-tour';
import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { subscription } from './subscription';
import type { AppNotice } from '../shared/one-time-notices';
import type { CliInstallStatus, NotificationSettings, BadgeSettings, ResolvedProtocolAction, TerminalColors, ThemeColors, ThemeDefinition, ThemeGradients, LiveAgentInfo, UpdateAgentAction, UpdateAgentActionResult } from '../shared/types';

export const app = {
  app: {
  openExternalUrl: (url: string) =>
    ipcRenderer.invoke(IPC.APP.OPEN_EXTERNAL_URL, url),
  getNotificationSettings: () =>
    ipcRenderer.invoke(IPC.APP.GET_NOTIFICATION_SETTINGS),
  saveNotificationSettings: (settings: NotificationSettings) =>
    ipcRenderer.invoke(IPC.APP.SAVE_NOTIFICATION_SETTINGS, settings),
  sendNotification: (title: string, body: string, silent: boolean, agentId?: string, projectId?: string, requestKey?: string) =>
    requestKey === undefined ? ipcRenderer.invoke(IPC.APP.SEND_NOTIFICATION, title, body, silent, agentId, projectId)
      : ipcRenderer.invoke(IPC.APP.SEND_NOTIFICATION, title, body, silent, agentId, projectId, requestKey),
  closeNotification: (agentId: string, projectId: string) =>
    ipcRenderer.invoke(IPC.APP.CLOSE_NOTIFICATION, agentId, projectId),
  onNotificationClicked: (callback: (agentId: string, projectId: string, requestKey?: string) => void) => {
    return subscription<[agentId: string, projectId: string, requestKey?: string]>(IPC.APP.NOTIFICATION_CLICKED)((agentId, projectId, requestKey) =>
      (requestKey === undefined ? callback(agentId, projectId) : callback(agentId, projectId, requestKey)));
  },
  onAgentAttention: subscription<[agentId: string, payload: { message: string; title?: string }]>(IPC.APP.AGENT_ATTENTION),
  /** Open Settings, at `page` when one is given (an agent's start_adding_device opens Annex Network, #3068). */
  onOpenSettings: (callback: (page?: string) => void) => {
    return subscription<[page?: unknown]>(IPC.APP.OPEN_SETTINGS)((page) => callback(typeof page === 'string' ? page : undefined));
  },
  onOpenAbout: subscription(IPC.APP.OPEN_ABOUT),
  onNotice: subscription<[notice: AppNotice]>(IPC.APP.NOTICE),

  getTheme: () =>
    ipcRenderer.invoke(IPC.APP.GET_THEME),
  saveTheme: (settings: { themeId: string }) =>
    ipcRenderer.invoke(IPC.APP.SAVE_THEME, settings),
  onThemeChanged: subscription(IPC.APP.THEME_CHANGED),
  syncPluginThemes: (themes: Array<{ id: string; name: string; type: 'dark' | 'light' }>) =>
    ipcRenderer.invoke(IPC.APP.SYNC_PLUGIN_THEMES, themes),
  syncActiveTheme: (theme: {
    id: string;
    type: 'dark' | 'light';
    colors: ThemeColors;
    terminal?: TerminalColors;
    gradients?: ThemeGradients;
    definition?: ThemeDefinition;
  }) =>
    ipcRenderer.invoke(IPC.APP.SYNC_ACTIVE_THEME, theme),
  updateTitleBarOverlay: (colors: { color: string; symbolColor: string }) =>
    ipcRenderer.invoke(IPC.APP.UPDATE_TITLE_BAR_OVERLAY, colors),
  getOrchestratorSettings: (): Promise<{ enabled: string[]; hookServerEnabled?: Record<string, boolean> }> =>
    ipcRenderer.invoke(IPC.APP.GET_ORCHESTRATOR_SETTINGS),
  saveOrchestratorSettings: (settings: { enabled?: string[]; hookServerEnabled?: Record<string, boolean> }) =>
    ipcRenderer.invoke(IPC.APP.SAVE_ORCHESTRATOR_SETTINGS, settings),
  setOrchestratorHookServer: (orchestratorId: string, enabled: boolean): Promise<void> =>
    ipcRenderer.invoke(IPC.APP.SET_ORCHESTRATOR_HOOK_SERVER, orchestratorId, enabled),
  getVersion: (): Promise<string> =>
    ipcRenderer.invoke(IPC.APP.GET_VERSION),
  isPreviewEligible: (): Promise<boolean> =>
    ipcRenderer.invoke(IPC.APP.IS_PREVIEW_ELIGIBLE),
  takePendingNotices: (): Promise<AppNotice[]> =>
    ipcRenderer.invoke(IPC.APP.TAKE_PENDING_NOTICES),
  getArchInfo: (): Promise<{ arch: string; platform: string; rosetta: boolean }> =>
    ipcRenderer.invoke(IPC.APP.GET_ARCH_INFO),
  getCliInstallStatus: (): Promise<CliInstallStatus> =>
    ipcRenderer.invoke(IPC.APP.GET_CLI_INSTALL_STATUS),
  installCli: (): Promise<CliInstallStatus> =>
    ipcRenderer.invoke(IPC.APP.INSTALL_CLI),
  uninstallCli: (): Promise<CliInstallStatus> =>
    ipcRenderer.invoke(IPC.APP.UNINSTALL_CLI),
  getHeadlessSettings: () =>
    ipcRenderer.invoke(IPC.APP.GET_HEADLESS_SETTINGS),
  saveHeadlessSettings: (settings: { enabled?: boolean; defaultMode?: string; projectOverrides?: Record<string, string> }) =>
    ipcRenderer.invoke(IPC.APP.SAVE_HEADLESS_SETTINGS, settings),
  /** Default access for new agents (#2761). */
  getDefaultAccess: (): Promise<AccessLevel> =>
    ipcRenderer.invoke(IPC.APP.GET_DEFAULT_ACCESS),
  setDefaultAccess: (level: AccessLevel): Promise<void> =>
    ipcRenderer.invoke(IPC.APP.SET_DEFAULT_ACCESS, level),
  /** App-wide orchestration settings (#2228): the global helper cap. */
  getOrchestrationSettings: (): Promise<{ globalHelperCap: number }> =>
    ipcRenderer.invoke(IPC.APP.GET_ORCHESTRATION_SETTINGS),
  saveOrchestrationSettings: (settings: { globalHelperCap: number }): Promise<void> =>
    ipcRenderer.invoke(IPC.APP.SAVE_ORCHESTRATION_SETTINGS, settings),
  onOrchestrationSettingsChanged: subscription<[settings: { globalHelperCap: number }]>(IPC.APP.ORCHESTRATION_SETTINGS_CHANGED),
  /** App-wide helper presets (#2671). */
  getHelperRouting: (options?: HelperRoutingReadOptions): Promise<HelperRoutingSettings> =>
    ipcRenderer.invoke(IPC.APP.GET_HELPER_ROUTING, options),
  updateHelperRouting: (update: HelperRoutingUpdate): Promise<HelperRoutingUpdateResult> =>
    ipcRenderer.invoke(IPC.APP.UPDATE_HELPER_ROUTING, update),
  /** Settings › Usage: each provider's plan limits and the tokens agents used, from the local log. */
  getUsageSummary: (days: UsageSummaryDays, options?: UsageSummaryOptions): Promise<UsageSummary> =>
    ipcRenderer.invoke(IPC.APP.GET_USAGE_SUMMARY, days, ...(options ? [options] : [])),
  setDockBadge: (count: number) =>
    ipcRenderer.invoke(IPC.APP.SET_DOCK_BADGE, count),
  getBadgeSettings: () =>
    ipcRenderer.invoke(IPC.APP.GET_BADGE_SETTINGS),
  saveBadgeSettings: (settings: BadgeSettings) =>
    ipcRenderer.invoke(IPC.APP.SAVE_BADGE_SETTINGS, settings),
  /** The welcome tour's own saved state (#2814), and whether its file couldn't be read. */
  getWelcomeTour: (): Promise<{ state: WelcomeTourState; unreadable: boolean; earlierRun?: boolean }> =>
    ipcRenderer.invoke(IPC.APP.GET_WELCOME_TOUR),
  saveWelcomeTour: (state: WelcomeTourState): Promise<WelcomeTourState> =>
    ipcRenderer.invoke(IPC.APP.SAVE_WELCOME_TOUR, state),
  getUpdateSettings: () =>
    ipcRenderer.invoke(IPC.APP.GET_UPDATE_SETTINGS),
  saveUpdateSettings: (settings: { autoUpdate?: boolean; previewChannel?: boolean; lastSeenVersion?: string }) =>
    ipcRenderer.invoke(IPC.APP.SAVE_UPDATE_SETTINGS, settings),
  checkForUpdates: () =>
    ipcRenderer.invoke(IPC.APP.CHECK_FOR_UPDATES),
  getUpdateStatus: () =>
    ipcRenderer.invoke(IPC.APP.GET_UPDATE_STATUS),
  getAppUpdateRequest: (): Promise<AppUpdateRequest | null> =>
    ipcRenderer.invoke(IPC.APP.GET_APP_UPDATE_REQUEST),
  cancelAppUpdateRequest: (requestId: string): Promise<AppUpdateRequest> =>
    ipcRenderer.invoke(IPC.APP.CANCEL_APP_UPDATE_REQUEST, requestId),
  onAppUpdateRequestChanged: subscription<[request: AppUpdateRequest | null]>(IPC.APP.APP_UPDATE_REQUEST_CHANGED),
  applyUpdate: () =>
    ipcRenderer.invoke(IPC.APP.APPLY_UPDATE),
  getLiveAgentsForUpdate: (): Promise<LiveAgentInfo[]> =>
    ipcRenderer.invoke(IPC.APP.GET_LIVE_AGENTS_FOR_UPDATE),
  getPendingResumes: () =>
    ipcRenderer.invoke(IPC.APP.GET_PENDING_RESUMES),
  getPendingProtocolAction: (): Promise<ResolvedProtocolAction | null> =>
    ipcRenderer.invoke(IPC.APP.GET_PENDING_PROTOCOL_ACTION),
  onProtocolAction: subscription<[action: ResolvedProtocolAction]>(IPC.APP.PROTOCOL_ACTION),
  resolveWorkingAgent: (agentId: string, action: UpdateAgentAction): Promise<UpdateAgentActionResult> =>
    ipcRenderer.invoke(IPC.APP.RESOLVE_WORKING_AGENT, agentId, action),
  confirmUpdateRestart: (data: { agentNames: Record<string, string>; agentMeta?: Record<string, unknown> }) =>
    ipcRenderer.invoke(IPC.APP.CONFIRM_UPDATE_RESTART, data),
  devSimulateUpdateRestart: (data: { agentNames: Record<string, string>; agentMeta?: Record<string, unknown> }) => {
    if (process.env.NODE_ENV !== 'development') return Promise.reject(new Error('dev-only API'));
    return ipcRenderer.invoke(IPC.APP.DEV_SIMULATE_UPDATE_RESTART, data);
  },
  onDevSimulateUpdateRestart: (callback: () => void) => {
    if (process.env.NODE_ENV !== 'development') return () => {};
    return subscription(IPC.APP.DEV_SIMULATE_UPDATE_RESTART)(callback);
  },
  getPendingReleaseNotes: () =>
    ipcRenderer.invoke(IPC.APP.GET_PENDING_RELEASE_NOTES),
  clearPendingReleaseNotes: () =>
    ipcRenderer.invoke(IPC.APP.CLEAR_PENDING_RELEASE_NOTES),
  getVersionHistory: () =>
    ipcRenderer.invoke(IPC.APP.GET_VERSION_HISTORY),
  readClipboardText: (): Promise<string> =>
    ipcRenderer.invoke(IPC.APP.READ_CLIPBOARD_TEXT),
  readClipboardImage: (): Promise<{ base64: string; mimeType: string } | null> =>
    ipcRenderer.invoke(IPC.APP.READ_CLIPBOARD_IMAGE),
  getSessionSettings: () =>
    ipcRenderer.invoke(IPC.APP.GET_SESSION_SETTINGS),
  saveSessionSettings: (settings: { promptForName: boolean; projectOverrides?: Record<string, boolean> }) =>
    ipcRenderer.invoke(IPC.APP.SAVE_SESSION_SETTINGS, settings),
  getSoundSettings: () =>
    ipcRenderer.invoke(IPC.APP.GET_SOUND_SETTINGS),
  saveSoundSettings: (settings: {
    activePack?: string | null;
    slotAssignments: Partial<Record<string, { packId: string }>>;
    eventSettings: Record<string, { enabled: boolean; volume: number }>;
    projectOverrides?: Record<string, {
      activePack?: string | null;
      slotAssignments?: Partial<Record<string, { packId: string }>>;
    }>;
  }) =>
    ipcRenderer.invoke(IPC.APP.SAVE_SOUND_SETTINGS, settings),
  onUpdateStatusChanged: subscription<[status: {
    state: string;
    availableVersion: string | null;
    releaseNotes: string | null;
    releaseMessage: string | null;
    downloadProgress: number;
    error: string | null;
    downloadPath: string | null;
    artifactUrl: string | null;
    applyAttempted: boolean;
  }]>(IPC.APP.UPDATE_STATUS_CHANGED),
  restart: () =>
    ipcRenderer.invoke(IPC.APP.RESTART),
  getExperimentalSettings: (): Promise<Record<string, boolean>> =>
    ipcRenderer.invoke(IPC.APP.GET_EXPERIMENTAL_SETTINGS),
  /** The flags file exists and can't be read, so getExperimentalSettings is partly a stand-in. */
  isExperimentalSettingsUnreadable: (): Promise<boolean> =>
    ipcRenderer.invoke(IPC.APP.IS_EXPERIMENTAL_SETTINGS_UNREADABLE),
  isChatTipReadUncertain: (): Promise<boolean> =>
    ipcRenderer.invoke(IPC.APP.IS_CHAT_TIP_READ_UNCERTAIN),
  saveExperimentalSettings: (settings: Record<string, boolean>) =>
    ipcRenderer.invoke(IPC.APP.SAVE_EXPERIMENTAL_SETTINGS, settings),
  },
};
