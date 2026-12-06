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
import type { AppUpdateFailureCategory } from './app-update';
import type { UsageSummaryDays } from './usage-summary';

export const APP_LOGGING_SETTINGS_PATH = '/api/v1/app/logging/settings';
export const APP_LOGGING_NAMESPACES_PATH = '/api/v1/app/logging/namespaces';
export const APP_THEME_PATH = '/api/v1/app/theme';
export const APP_ORCHESTRATORS_PATH = '/api/v1/app/orchestrators';
export const APP_HEADLESS_SETTINGS_PATH = '/api/v1/app/headless-settings';
export const APP_ORCHESTRATION_SETTINGS_PATH = '/api/v1/app/orchestration-settings';
export const APP_SESSION_SETTINGS_PATH = '/api/v1/app/session-settings';
export const APP_EXPERIMENTAL_SETTINGS_PATH = '/api/v1/app/experimental-settings';
export const APP_USAGE_SUMMARY_PATH = '/api/v1/app/usage-summary';
export const APP_SOUND_PACKS_PATH = '/api/v1/app/sound-packs';
export const APP_UPDATE_STATUS_PATH = '/api/v1/app/update-status';

export function appUsageSummaryPath(days: UsageSummaryDays, options?: { refreshQuota?: boolean }): string {
  const qs = new URLSearchParams({ days: String(days) });
  if (options?.refreshQuota === true) qs.set('refreshQuota', 'true');
  return `${APP_USAGE_SUMMARY_PATH}?${qs.toString()}`;
}

const REVISION_PATTERN = /^[a-f0-9]{64}$/;
const LOG_NAMESPACE_PATTERN = /^[A-Za-z0-9:._-]{1,128}$/;

export const MAX_LOG_NAMESPACES_PATCH = 256;
export const VALID_LOG_RETENTIONS: readonly LogRetention[] = ['low', 'medium', 'high', 'unlimited'];
export const VALID_LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

export function isValidAppParityRevision(value: unknown): value is string {
  return typeof value === 'string' && REVISION_PATTERN.test(value);
}

export function isValidLogNamespace(value: unknown): value is string {
  return typeof value === 'string' && LOG_NAMESPACE_PATTERN.test(value);
}

export function isValidLogRetention(value: unknown): value is LogRetention {
  return typeof value === 'string' && (VALID_LOG_RETENTIONS as readonly string[]).includes(value);
}

export function isValidLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && (VALID_LOG_LEVELS as readonly string[]).includes(value);
}

export interface RemoteLoggingSettingsResponse {
  settings: LoggingSettings;
  revision: string;
}

export interface RemoteLoggingNamespacesResponse {
  namespaces: string[];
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
}

export interface RemoteOrchestratorSettings {
  enabled: string[];
  hookServerEnabled?: Partial<Record<string, boolean>>;
  autoDetected?: boolean;
}

export interface RemoteOrchestratorSettingsResponse {
  settings: RemoteOrchestratorSettings;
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
