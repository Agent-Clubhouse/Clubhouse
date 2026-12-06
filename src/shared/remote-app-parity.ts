/**
 * Shared route paths, types and strict validators for remote app settings and
 * logging parity (#4140, #4674).
 */
import type {
  LogLevel,
  LogRetention,
  LoggingSettings,
  SoundPackInfo,
  SpawnMode,
  ThemeId,
  UpdateState,
} from './types';
import type { AccessLevel } from './agent-access';
import type { AppUpdateFailureCategory } from './app-update';
import type {
  FeedbackConnectResult,
  FeedbackDisconnectResult,
  FeedbackHeldClearResult,
  FeedbackHeldReleaseResult,
  FeedbackStatus,
} from './feedback-types';
import type { UsageSummaryDays } from './usage-summary';

export const APP_LOGGING_SETTINGS_PATH = '/api/v1/app/logging/settings';
export const APP_LOGGING_NAMESPACES_PATH = '/api/v1/app/logging/namespaces';
export const APP_THEME_PATH = '/api/v1/app/theme';
export const APP_ORCHESTRATORS_PATH = '/api/v1/app/orchestrators';
export const APP_ORCHESTRATORS_HOOK_SERVER_PATH = '/api/v1/app/orchestrators/hook-server';
export const APP_HEADLESS_SETTINGS_PATH = '/api/v1/app/headless-settings';
export const APP_DEFAULT_ACCESS_PATH = '/api/v1/app/default-access';
export const APP_ORCHESTRATION_SETTINGS_PATH = '/api/v1/app/orchestration-settings';
export const APP_SESSION_SETTINGS_PATH = '/api/v1/app/session-settings';
export const APP_EXPERIMENTAL_SETTINGS_PATH = '/api/v1/app/experimental-settings';
export const APP_USAGE_SUMMARY_PATH = '/api/v1/app/usage-summary';
export const APP_SOUND_PACKS_PATH = '/api/v1/app/sound-packs';
export const APP_UPDATE_STATUS_PATH = '/api/v1/app/update-status';
export const APP_FEEDBACK_STATUS_PATH = '/api/v1/app/feedback/status';
export const APP_FEEDBACK_CONNECT_PATH = '/api/v1/app/feedback/connect';
export const APP_FEEDBACK_DISCONNECT_PATH = '/api/v1/app/feedback/disconnect';
export const APP_FEEDBACK_HELD_RELEASE_PATH = '/api/v1/app/feedback/held/release';
export const APP_FEEDBACK_HELD_CLEAR_PATH = '/api/v1/app/feedback/held/clear';

export function appSoundPackDeletePath(packId: string): string {
  return `${APP_SOUND_PACKS_PATH}/${encodeURIComponent(packId)}`;
}

export function appUsageSummaryPath(days: UsageSummaryDays, options?: { refreshQuota?: boolean }): string {
  const qs = new URLSearchParams({ days: String(days) });
  if (options?.refreshQuota === true) qs.set('refreshQuota', 'true');
  return `${APP_USAGE_SUMMARY_PATH}?${qs.toString()}`;
}

const REVISION_PATTERN = /^[a-f0-9]{64}$/;
const LOG_NAMESPACE_PATTERN = /^[A-Za-z0-9:._-]{1,128}$/;
const ORCHESTRATOR_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const MAX_LOG_NAMESPACES_PATCH = 256;
export const MAX_LOG_NAMESPACES_RESPONSE = 512;
export const MAX_LOG_NAMESPACES_RESPONSE_BYTES = 64 * 1024;
export const MAX_ORCHESTRATOR_ENTRIES = 32;
export const MAX_PROJECT_OVERRIDES_PATCH = 200;
export const MAX_SOUND_PACKS_RESPONSE = 128;
export const MAX_SOUND_PACKS_RESPONSE_BYTES = 128 * 1024;
export const MAX_AVAILABLE_THEMES_RESPONSE = 256;
export const MAX_AVAILABLE_THEMES_RESPONSE_BYTES = 64 * 1024;
export const MAX_FEEDBACK_HELD_TOKEN_LENGTH = 128;
export const MAX_FEEDBACK_INVITATION_LENGTH = 256;
export const MAX_FEEDBACK_INVITATION_BYTES = 1024;
export const MAX_FEEDBACK_STORAGE_REASON_LENGTH = 128;
export const VALID_LOG_RETENTIONS: readonly LogRetention[] = ['low', 'medium', 'high', 'unlimited'];
export const VALID_LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

function hasControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function isValidAppParityRevision(value: unknown): value is string {
  return typeof value === 'string' && REVISION_PATTERN.test(value);
}

export function isValidLogNamespace(value: unknown): value is string {
  return typeof value === 'string' && LOG_NAMESPACE_PATTERN.test(value);
}

export function isValidOrchestratorId(value: unknown): value is string {
  return typeof value === 'string' && ORCHESTRATOR_ID_PATTERN.test(value);
}

export function isValidThemeIdInput(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !hasControlChar(value);
}

export function isValidSoundPackId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 100
    && value !== '.'
    && value !== '..'
    && !/[\\/]/.test(value)
    && !value.includes('..')
    && !hasControlChar(value);
}

export function isValidLogRetention(value: unknown): value is LogRetention {
  return typeof value === 'string' && (VALID_LOG_RETENTIONS as readonly string[]).includes(value);
}

export function isValidLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && (VALID_LOG_LEVELS as readonly string[]).includes(value);
}

export function isValidFeedbackHeldToken(value: unknown): value is string {
  return typeof value === 'string'
    && value.length >= 1
    && value.length <= MAX_FEEDBACK_HELD_TOKEN_LENGTH
    && !hasControlChar(value);
}

const utf8Encoder = new TextEncoder();

export function isValidFeedbackInvitation(value: unknown): value is string {
  return typeof value === 'string'
    && value.trim().length >= 1
    && value.length <= MAX_FEEDBACK_INVITATION_LENGTH
    && utf8Encoder.encode(value).byteLength <= MAX_FEEDBACK_INVITATION_BYTES
    && !hasControlChar(value);
}

export interface RemoteLoggingSettingsResponse {
  settings: LoggingSettings;
  revision: string;
}

export interface RemoteLoggingNamespacesResponse {
  namespaces: string[];
  truncated?: true;
}

export interface RemoteLoggingSettingsPatch {
  expectedRevision: string;
  enabled?: boolean;
  namespaces?: Record<string, boolean>;
  retention?: LogRetention;
  minLogLevel?: LogLevel;
  diagBudgetNoteDismissed?: boolean;
}

export interface RemoteThemeSummary {
  id: string;
  name: string;
  type: 'dark' | 'light';
  source: 'builtin' | 'plugin';
}

export interface RemoteThemeResponse {
  settings: { themeId: ThemeId };
  availableThemes: RemoteThemeSummary[];
  revision: string;
  truncated?: true;
}

export interface RemoteOrchestratorSettings {
  enabled: string[];
  hookServerEnabled?: Partial<Record<string, boolean>>;
  autoDetected?: boolean;
}

export interface RemoteRegisteredOrchestrator {
  id: string;
  displayName: string;
}

export interface RemoteOrchestratorSettingsResponse {
  settings: RemoteOrchestratorSettings;
  registeredProviders: RemoteRegisteredOrchestrator[];
  revision: string;
}

export interface RemoteHeadlessSettingsResponse {
  defaultMode: SpawnMode;
  enabled?: boolean;
  projectOverridesById: Record<string, SpawnMode>;
  revision: string;
}

export interface RemoteOrchestrationSettingsResponse {
  settings: {
    globalHelperCap: number;
    controllerHelperCap?: number;
    helperPresets?: Record<string, unknown>;
    helperPresetsRevision?: number;
    autoHelpers?: boolean;
    copilotAuto?: boolean;
    helperAutoBudget?: unknown;
    helperAutoRules?: unknown[];
  };
  revision: string;
}

export interface RemoteSessionSettingsResponse {
  promptForName: boolean;
  projectOverridesById: Record<string, boolean>;
  revision: string;
}

export interface RemoteExperimentalSettingsResponse {
  settings: Record<string, boolean>;
  unreadable: boolean;
  previewEligible: boolean;
  revision: string;
}

export interface RemoteSoundPacksResponse {
  packs: SoundPackInfo[];
  truncated?: true;
}

export interface RemoteUpdateStatusResponse {
  state: UpdateState;
  currentVersion: string;
  availableVersion: string | null;
  releaseNotes: string | null;
  releaseMessage: string | null;
  downloadProgress: number;
  errorCategory?: AppUpdateFailureCategory;
  /** Fixed public failure message mapped from errorCategory; raw host errors never leave the host. */
  error: string | null;
  artifactUrl: string | null;
  applyAttempted: boolean;
  lastCheck: string | null;
  unsupportedReason: string | null;
}

export interface RemoteThemeSaveRequest {
  expectedRevision: string;
  themeId: ThemeId;
}

export interface RemoteOrchestratorSettingsPatch {
  expectedRevision: string;
  enabled: string[];
}

export interface RemoteOrchestratorHookServerRequest {
  expectedRevision: string;
  orchestratorId: string;
  enabled: boolean;
}

export interface RemoteHeadlessSettingsPatch {
  expectedRevision: string;
  defaultMode?: SpawnMode;
  projectOverridesById?: Record<string, SpawnMode | null>;
}

export interface RemoteDefaultAccessResponse {
  level: AccessLevel;
  revision: string;
}

export interface RemoteDefaultAccessRequest {
  expectedRevision: string;
  level: AccessLevel;
}

export interface RemoteOrchestrationSettingsPatch {
  expectedRevision: string;
  globalHelperCap: number;
  controllerHelperCap?: number;
}

export interface RemoteSessionSettingsPatch {
  expectedRevision: string;
  promptForName?: boolean;
  projectOverridesById?: Record<string, boolean | null>;
}

export interface RemoteDeleteSoundPackResponse {
  deleted: true;
  packId: string;
}

export interface RemoteFeedbackConnectRequest {
  invitation: string;
}

export interface RemoteFeedbackReleaseHeldRequest {
  releaseToken: string;
}

export interface RemoteFeedbackClearHeldRequest {
  clearToken: string;
}

export type RemoteFeedbackStatusResponse = FeedbackStatus;
export type RemoteFeedbackConnectResponse = FeedbackConnectResult;
export type RemoteFeedbackDisconnectResponse = FeedbackDisconnectResult;
export type RemoteFeedbackReleaseHeldResponse = FeedbackHeldReleaseResult;
export type RemoteFeedbackClearHeldResponse = FeedbackHeldClearResult;
