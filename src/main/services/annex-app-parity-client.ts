/** Another computer's app settings, feedback, usage, update status and Annex settings (#4140, #4674, #4676). */
import { hasForbiddenAnnexDeviceNameChars, MAX_ANNEX_DEVICE_NAME_LENGTH } from '../../shared/annex-device-name';
import type { FeedbackConnectResult, FeedbackDisconnectResult, FeedbackHeldClearResult, FeedbackHeldReleaseResult, FeedbackStatus } from '../../shared/feedback-types';
import * as app from '../../shared/remote-app-parity';
import type { AnnexNetworkMemberListing, AnnexSettings, RemoteAnnexNetworkMembersResult } from '../../shared/types';
import { USAGE_SUMMARY_DAYS, type UsageSummary, type UsageSummaryDays, type UsageSummaryOptions } from '../../shared/usage-summary';
import {
  answer, anyList, anyRecord, bool, checked, count, either, hostCalls, listOf, need, nullable, num, oneOf, onlyTrue, optional, record, text,
  type Answer, type HostSend, type Read,
} from './annex-host-call';

const logging = answer('logging settings', checked<app.RemoteLoggingSettingsResponse>({ revision: text, settings: anyRecord }));
const theme = answer('theme', record({
  settings: checked<app.RemoteThemeResponse['settings']>({ themeId: text }),
  availableThemes: anyList as Read<app.RemoteThemeResponse['availableThemes']>, revision: text, truncated: onlyTrue,
}));
const orchestrators = answer('orchestrator settings', checked<app.RemoteOrchestratorSettingsResponse>({ revision: text, settings: checked({ enabled: anyList }), registeredProviders: anyList }));
const headless = answer('headless settings', checked<app.RemoteHeadlessSettingsResponse>({ revision: text, defaultMode: oneOf('headless', 'interactive'), projectOverridesById: anyRecord }));
const orchestration = answer('orchestration settings', checked<app.RemoteOrchestrationSettingsResponse>({ revision: text, settings: checked({ globalHelperCap: num }) }));
const sessions = answer('session settings', checked<app.RemoteSessionSettingsResponse>({ revision: text, promptForName: bool, projectOverridesById: anyRecord }));
const defaultAccess = answer('default access', checked<app.RemoteDefaultAccessResponse>({ revision: text, level: text }));
const experimental = answer('experimental settings', checked<app.RemoteExperimentalSettingsResponse>({ revision: text, settings: anyRecord, unreadable: bool, previewEligible: bool }));

const feedback = checked<FeedbackStatus>({
  started: bool,
  state: oneOf(
    'disconnected', 'checking', 'connecting', 'connected', 'offline', 'stopped', 'disconnecting',
    'expired', 'access-required', 'connection-uncertain', 'enrollment-response-rejected', 'storage-unavailable', 'migration-required',
  ),
  connected: bool, enrolled: bool, canCapture: bool,
  notice: nullable(oneOf('expired', 'access-required', 'connection-uncertain', 'enrollment-response-rejected', 'migration-required')),
  expiresAt: nullable(text),
  storage: either(checked({ available: oneOf(true) }), checked({ available: oneOf(false), reason: text })),
  outbox: checked<FeedbackStatus['outbox']>({
    state: text, pending: num, blocked: num, correlationWaiting: optional(num), heldForEnrollment: num, heldBytes: num, heldUnreadable: num,
    heldUnreadableBytes: num, releaseToken: nullable(text), clearToken: nullable(text), bytes: num, maxItems: num, maxBytes: num,
  }),
  received: listOf(text),
});
const heldFeedback = { remaining: num, failed: num, code: optional(oneOf('stale-release', 'not-enrolled', 'storage-unavailable')), status: feedback };

const annexSettings = checked<AnnexSettings>({
  enableServer: bool, enableClient: bool, deviceName: text, alias: text, icon: text, color: text, autoReconnect: bool,
  loopbackOnly: optional(bool), reachableAs: optional(text), networkEnabled: optional(bool), acceptHandoffs: optional(bool), statusDebug: optional(bool),
});
const networkMember = checked<AnnexNetworkMemberListing>({ fingerprint: text, name: text, kind: oneOf('desktop', 'phone'), connected: bool, memberCount: count, lastHeard: text });

export function appParityCalls(send: HostSend) {
  const host = hostCalls(send);
  const read = <T>(path: string, expected: Answer<T>) => async (machine: string): Promise<T> => host.get(machine, path, expected);
  /** A change names the revision it was made from. */
  const save = <Change extends { expectedRevision: string }, T>(method: 'patch' | 'post', path: string, expected: Answer<T>) => async (machine: string, change: Change): Promise<T> => {
    need(app.isValidAppParityRevision(change.expectedRevision), 'expectedRevision');
    return host[method](machine, path, change, expected);
  };
  return {
    requestAppLoggingSettings: read(app.APP_LOGGING_SETTINGS_PATH, logging),
    requestSaveAppLoggingSettings: save<app.RemoteLoggingSettingsPatch, app.RemoteLoggingSettingsResponse>('patch', app.APP_LOGGING_SETTINGS_PATH, logging),
    requestAppLoggingNamespaces: read<app.RemoteLoggingNamespacesResponse>(app.APP_LOGGING_NAMESPACES_PATH, answer('logging namespaces', record({ namespaces: listOf(text), truncated: onlyTrue }))),
    requestAppTheme: read<app.RemoteThemeResponse>(app.APP_THEME_PATH, theme),
    requestSaveAppTheme: save<app.RemoteThemeSaveRequest, app.RemoteThemeResponse>('post', app.APP_THEME_PATH, theme),
    requestAppOrchestratorSettings: read(app.APP_ORCHESTRATORS_PATH, orchestrators),
    requestSaveAppOrchestratorSettings: save<app.RemoteOrchestratorSettingsPatch, app.RemoteOrchestratorSettingsResponse>('patch', app.APP_ORCHESTRATORS_PATH, orchestrators),
    requestSetAppOrchestratorHookServer: save<app.RemoteOrchestratorHookServerRequest, app.RemoteOrchestratorSettingsResponse>('post', app.APP_ORCHESTRATORS_HOOK_SERVER_PATH, orchestrators),
    requestAppHeadlessSettings: read(app.APP_HEADLESS_SETTINGS_PATH, headless),
    requestSaveAppHeadlessSettings: save<app.RemoteHeadlessSettingsPatch, app.RemoteHeadlessSettingsResponse>('patch', app.APP_HEADLESS_SETTINGS_PATH, headless),
    requestAppOrchestrationSettings: read(app.APP_ORCHESTRATION_SETTINGS_PATH, orchestration),
    requestSaveAppOrchestrationSettings: save<app.RemoteOrchestrationSettingsPatch, app.RemoteOrchestrationSettingsResponse>('patch', app.APP_ORCHESTRATION_SETTINGS_PATH, orchestration),
    requestAppSessionSettings: read(app.APP_SESSION_SETTINGS_PATH, sessions),
    requestSaveAppSessionSettings: save<app.RemoteSessionSettingsPatch, app.RemoteSessionSettingsResponse>('patch', app.APP_SESSION_SETTINGS_PATH, sessions),
    requestAppDefaultAccess: read(app.APP_DEFAULT_ACCESS_PATH, defaultAccess),
    requestSetAppDefaultAccess: save<app.RemoteDefaultAccessRequest, app.RemoteDefaultAccessResponse>('post', app.APP_DEFAULT_ACCESS_PATH, defaultAccess),
    requestAppExperimentalSettings: read(app.APP_EXPERIMENTAL_SETTINGS_PATH, experimental),
    requestAppUpdateStatus: read(app.APP_UPDATE_STATUS_PATH, answer('update status', checked<app.RemoteUpdateStatusResponse>({ state: text, currentVersion: text }))),
    async requestAppUsageSummary(machine: string, days: UsageSummaryDays, options?: UsageSummaryOptions): Promise<UsageSummary> {
      if (!USAGE_SUMMARY_DAYS.includes(days)) throw new Error('days must be 1 or 7');
      return host.get(machine, app.appUsageSummaryPath(days, options), answer('usage summary', checked<UsageSummary>({ providers: anyList })));
    },

    requestAppFeedbackStatus: read(app.APP_FEEDBACK_STATUS_PATH, answer('feedback status', feedback)),
    async requestConnectAppFeedback(machine: string, invitation: string): Promise<FeedbackConnectResult> {
      need(app.isValidFeedbackInvitation(invitation), 'invitation');
      return host.post(machine, app.APP_FEEDBACK_CONNECT_PATH, { invitation }, answer('feedback connect', record({ connected: bool, status: feedback })));
    },
    async requestDisconnectAppFeedback(machine: string): Promise<FeedbackDisconnectResult> {
      return host.post(machine, app.APP_FEEDBACK_DISCONNECT_PATH, {}, answer('feedback disconnect', record({ forgotten: bool, revoked: nullable(bool), status: feedback })));
    },
    async requestReleaseHeldAppFeedback(machine: string, releaseToken: string): Promise<FeedbackHeldReleaseResult> {
      need(app.isValidFeedbackHeldToken(releaseToken), 'releaseToken');
      return host.post(machine, app.APP_FEEDBACK_HELD_RELEASE_PATH, { releaseToken }, answer('feedback release-held', record({ released: num, ...heldFeedback })));
    },
    async requestClearHeldAppFeedback(machine: string, clearToken: string): Promise<FeedbackHeldClearResult> {
      need(app.isValidFeedbackHeldToken(clearToken), 'clearToken');
      return host.post(machine, app.APP_FEEDBACK_HELD_CLEAR_PATH, { clearToken }, answer('feedback clear-held', record({ cleared: num, ...heldFeedback })));
    },

    async requestAnnexSettings(machine: string): Promise<AnnexSettings> {
      return (await host.get(machine, '/api/v1/annex/settings', answer('Annex settings', record({ settings: annexSettings })))).settings;
    },
    async requestAnnexNetworkMembers(machine: string): Promise<RemoteAnnexNetworkMembersResult> {
      const { members, truncated } = await host.get(machine, '/api/v1/annex/network-members', answer('Annex network members', record({ members: listOf(networkMember), truncated: onlyTrue })));
      return { members, truncated: truncated === true };
    },
    async requestRenameAnnexDevice(machine: string, deviceFingerprint: string, name: string): Promise<boolean> {
      const fits = (value: string, max: number) => !!value && value.length <= max && !hasForbiddenAnnexDeviceNameChars(value);
      need(fits(deviceFingerprint, 256), 'device fingerprint');
      need(fits(name, MAX_ANNEX_DEVICE_NAME_LENGTH), 'device name');
      return (await host.post(machine, '/api/v1/annex/devices/rename', { fingerprint: deviceFingerprint, name }, answer('Annex rename', record({ renamed: bool })))).renamed;
    },
  };
}
