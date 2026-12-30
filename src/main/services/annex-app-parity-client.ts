/** Another computer's app settings, feedback and usage (#4140, #4674). */
import type { FeedbackConnectResult, FeedbackDisconnectResult, FeedbackHeldClearResult, FeedbackHeldReleaseResult, FeedbackStatus } from '../../shared/feedback-types';
import { THEME_APPEARANCES } from '../../shared/theme-pairs';
import * as app from '../../shared/remote-app-parity';
import { USAGE_SUMMARY_DAYS, type UsageSummary, type UsageSummaryDays, type UsageSummaryOptions } from '../../shared/usage-summary';
import {
  answer, anyList, anyRecord, bool, checked, either, hostCalls, listOf, need, nullable, num, oneOf, onlyTrue, optional, record, text,
  type Answer, type HostSend, type Read,
} from './annex-host-call';

const logging = answer('logging settings', checked<app.RemoteLoggingSettingsResponse>({ revision: text, settings: anyRecord }));
const theme = answer('theme', record({
  settings: checked<app.RemoteThemeResponse['settings']>({ themeId: text }),
  paired: optional(record({ pairId: optional(text), appearance: oneOf(...THEME_APPEARANCES), side: oneOf('light', 'dark') })),
  availableThemes: anyList as Read<app.RemoteThemeResponse['availableThemes']>, revision: text, truncated: onlyTrue,
}));
const orchestrators = answer('orchestrator settings', checked<app.RemoteOrchestratorSettingsResponse>({ revision: text, settings: checked({ enabled: anyList }), registeredProviders: anyList }));
const headless = answer('headless settings', checked<app.RemoteHeadlessSettingsResponse>({ revision: text, defaultMode: oneOf('headless', 'interactive'), projectOverridesById: anyRecord }));
const defaultAccess = answer('default access', checked<app.RemoteDefaultAccessResponse>({ revision: text, level: text }));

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
    requestAppDefaultAccess: read(app.APP_DEFAULT_ACCESS_PATH, defaultAccess),
    requestSetAppDefaultAccess: save<app.RemoteDefaultAccessRequest, app.RemoteDefaultAccessResponse>('post', app.APP_DEFAULT_ACCESS_PATH, defaultAccess),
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
  };
}
