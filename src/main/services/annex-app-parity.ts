/**
 * Host read/write handlers for remote app settings and logging parity (#4140, #4674).
 *
 * Every handler delegates to the same host service functions and validation rules
 * as the corresponding local IPC handler in src/main/ipc/app-handlers.ts, without
 * leaking local filesystem paths, raw host error text or secret-adjacent values.
 */
import { createHash } from 'crypto';
import * as path from 'path';
import { app } from 'electron';
import { isAccessLevel, type AccessLevel } from '../../shared/agent-access';
import { APP_UPDATE_FAILURE_MESSAGES } from '../../shared/app-update';
import { canonical } from '../../shared/canonical';
import { IPC } from '../../shared/ipc-channels';
import { listLogNamespaces } from '../../shared/log-namespaces';
import { MAX_HELPER_LIMIT } from '../../shared/orchestration-policy';
import { isValidParityId } from '../../shared/remote-agent-parity';
import {
  isValidAppParityRevision,
  isValidFeedbackHeldToken,
  isValidFeedbackInvitation,
  isValidLogLevel,
  isValidLogNamespace,
  isValidLogRetention,
  isValidOrchestratorId,
  isValidSoundPackId,
  isValidThemeIdInput,
  MAX_AVAILABLE_THEMES_RESPONSE,
  MAX_AVAILABLE_THEMES_RESPONSE_BYTES,
  MAX_FEEDBACK_HELD_TOKEN_LENGTH,
  MAX_FEEDBACK_STORAGE_REASON_LENGTH,
  MAX_LOG_NAMESPACES_PATCH,
  MAX_LOG_NAMESPACES_RESPONSE,
  MAX_LOG_NAMESPACES_RESPONSE_BYTES,
  MAX_ORCHESTRATOR_ENTRIES,
  MAX_PROJECT_OVERRIDES_PATCH,
  MAX_SOUND_PACKS_RESPONSE,
  MAX_SOUND_PACKS_RESPONSE_BYTES,
  type RemoteDefaultAccessResponse,
  type RemoteDeleteSoundPackResponse,
  type RemoteExperimentalSettingsResponse,
  type RemoteHeadlessSettingsResponse,
  type RemoteLoggingNamespacesResponse,
  type RemoteLoggingSettingsResponse,
  type RemoteOrchestrationSettingsResponse,
  type RemoteOrchestratorSettingsResponse,
  type RemoteSessionSettingsResponse,
  type RemoteSoundPacksResponse,
  type RemoteThemeResponse,
  type RemoteThemeSummary,
  type RemoteUpdateStatusResponse,
} from '../../shared/remote-app-parity';
import type {
  FeedbackConnectResult,
  FeedbackDisconnectResult,
  FeedbackHeldClearResult,
  FeedbackHeldReleaseResult,
  FeedbackStatus,
} from '../../shared/feedback-types';
import { REMOTE_APP_SETTING_DEFINITIONS } from '../../shared/remote-app-settings';
import {
  COPILOT_ACP_REMOVED_NOTICE_KEY,
  PREVIEW_ONLY_EXPERIMENTAL_FLAGS,
  STRUCTURED_MODE_REMOVED_NOTICE_KEY,
  type ExperimentalSettings,
  type LoggingSettings,
  type Project,
  type SoundPackInfo,
  type SpawnMode,
  type ThemeId,
  type UpdateSettings,
  type UpdateStatus,
} from '../../shared/types';
import { USAGE_SUMMARY_DAYS, type UsageSummary, type UsageSummaryDays, type UsageSummaryOptions } from '../../shared/usage-summary';
import { BUILTIN_THEMES } from '../../renderer/themes';
import { getAllProviders, getProvider } from '../orchestrators';
import { getDiagNamespaces } from '../telemetry/diag';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { settingsChanged, themeChanged } from '../telemetry/feature-events';
import { syncLocalRecording } from '../telemetry/local-control';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import * as autoUpdateService from './auto-update-service';
import * as experimentalSettings from './experimental-settings';
import * as framebriar from './framebriar';
import { stoppedFeedbackStatus } from './framebriar/feedback-service';
import * as freeAgentSettings from './free-agent-settings';
import * as headlessSettings from './headless-settings';
import { onOrchestratorHookServerChanged } from './hook-server-toggle';
import * as logSettings from './log-settings';
import * as orchestrationSettings from './orchestration-settings';
import * as orchestratorSettings from './orchestrator-settings';
import { getPluginThemes, type PluginThemeSummary } from './plugin-theme-store';
import * as projectStore from './project-store';
import { isPreviewEligible } from './preview-eligible';
import { maskSyntheticQuotaView } from './provider-quota';
import * as sessionSettings from './session-settings';
import { peekStoredSettingsSync, type PeekedSettings, type SettingsCommitPrecondition } from './settings-store';
import { SoundPackNotPublishedError } from './sound-pack-import-model';
import * as soundService from './sound-service';
import * as themeService from './theme-service';
import { providerQuotaProjections, readUsageSummary } from './usage-summary';

export interface AppParityReply {
  status: number;
  body: unknown;
  /** Set when a mutation has already committed on the host so post-run auth rechecks report 409 committed instead of 403. */
  committed?: boolean;
}

class AppParityRefusal extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) {
    super(message ?? code);
  }
}

export interface AnnexAppParityDeps {
  peekSettings: (filename: string) => PeekedSettings;
  getLoggingSettings: () => LoggingSettings;
  updateLoggingSettings: (
    fn: (current: LoggingSettings) => LoggingSettings,
    precondition?: SettingsCommitPrecondition,
  ) => Promise<LoggingSettings>;
  syncLocalRecording: () => Promise<void>;
  getLogNamespaces: () => string[];
  getThemeSettings: () => { themeId: ThemeId };
  updateThemeSettings: (
    fn: (current: { themeId: ThemeId }) => { themeId: ThemeId },
    precondition?: SettingsCommitPrecondition,
  ) => Promise<{ themeId: ThemeId }>;
  recordThemeChanged: (themeId: ThemeId) => void;
  broadcastThemeChangedToWindows: () => void;
  broadcastThemeChangedToAnnex: () => void;
  getBuiltinThemes: () => ReadonlyArray<{ id: string; name: string; type: 'dark' | 'light' }>;
  getPluginThemes: () => PluginThemeSummary[];
  getOrchestratorSettings: () => orchestratorSettings.OrchestratorSettings;
  getRegisteredProviders: () => ReadonlyArray<{ id: string; displayName: string }>;
  updateOrchestratorSettingsChecked: (
    partial: Partial<orchestratorSettings.OrchestratorSettings>,
    isAvailable: (id: string) => Promise<boolean>,
    precondition?: SettingsCommitPrecondition,
  ) => Promise<orchestratorSettings.OrchestratorSettings>;
  isOrchestratorAvailable: (id: string) => Promise<boolean>;
  setOrchestratorHookServerEnabled: (
    orchestratorId: string,
    enabled: boolean,
    precondition?: SettingsCommitPrecondition,
  ) => Promise<orchestratorSettings.OrchestratorSettings>;
  onOrchestratorHookServerChanged: (orchestratorId: string, enabled: boolean) => Promise<void>;
  getHeadlessSettings: () => headlessSettings.HeadlessSettings;
  updateHeadlessSettings: (
    fn: (current: headlessSettings.HeadlessSettings) => headlessSettings.HeadlessSettings,
    precondition?: SettingsCommitPrecondition,
  ) => Promise<headlessSettings.HeadlessSettings>;
  getDefaultAccess: () => AccessLevel;
  setDefaultAccess: (level: AccessLevel, precondition?: SettingsCommitPrecondition) => Promise<void>;
  getOrchestrationSettings: () => orchestrationSettings.OrchestrationSettings;
  saveOrchestrationSettings: (
    settings: orchestrationSettings.OrchestrationSettings,
    options?: { expectedCap?: number; precondition?: SettingsCommitPrecondition },
  ) => Promise<void>;
  broadcastOrchestrationSettingsChanged: (settings: orchestrationSettings.OrchestrationSettings) => void;
  getSessionSettings: () => sessionSettings.SessionSettings;
  updateSessionSettings: (
    fn: (current: sessionSettings.SessionSettings) => sessionSettings.SessionSettings,
    precondition?: SettingsCommitPrecondition,
  ) => Promise<sessionSettings.SessionSettings>;
  getExperimentalSettingsForRenderer: () => ExperimentalSettings;
  isExperimentalSettingsUnreadable: () => boolean;
  isPreviewEligible: () => boolean;
  listProjects: () => Promise<Project[]>;
  readUsageSummary: (days: UsageSummaryDays, options?: UsageSummaryOptions) => Promise<UsageSummary>;
  maskSyntheticQuotaView: typeof maskSyntheticQuotaView;
  providerQuotaProjections: typeof providerQuotaProjections;
  getAllSoundPacks: () => Promise<SoundPackInfo[]>;
  deleteSoundPack: (packId: string, assertAuthorized?: () => void) => Promise<boolean>;
  getUpdateStatus: () => UpdateStatus;
  getUpdateSettings: () => UpdateSettings;
  getAppVersion: () => string;
  getSelfUpdateUnsupportedReason: () => string | null;
  isFeedbackEnabled: () => boolean;
  getStoppedFeedbackStatus: () => FeedbackStatus;
  getFeedbackStatus: () => Promise<FeedbackStatus>;
  connectFeedback: (invitation: string, assertAuthorized?: () => void) => Promise<FeedbackConnectResult>;
  disconnectFeedback: (assertAuthorized?: () => void) => Promise<FeedbackDisconnectResult>;
  releaseHeldFeedback: (releaseToken: string, assertAuthorized?: () => void) => Promise<FeedbackHeldReleaseResult>;
  clearHeldFeedback: (clearToken: string, assertAuthorized?: () => void) => Promise<FeedbackHeldClearResult>;
  recordSettingsChanged: (section: Parameters<typeof settingsChanged>[0]) => void;
  broadcastSnapshotRefresh: () => void;
}

function getDefaultDeps(): AnnexAppParityDeps {
  return {
    peekSettings: (filename) => peekStoredSettingsSync(filename, { maxBytes: 64 * 1024 }),
    getLoggingSettings: () => logSettings.getSettings(),
    updateLoggingSettings: (fn, precondition) => logSettings.updateSettings(fn, precondition),
    syncLocalRecording: () => syncLocalRecording(),
    getLogNamespaces: () => listLogNamespaces(getDiagNamespaces()),
    getThemeSettings: () => themeService.getSettings(),
    updateThemeSettings: (fn, precondition) => themeService.updateSettings(fn, precondition),
    recordThemeChanged: (themeId) => themeChanged(themeId),
    broadcastThemeChangedToWindows: () => broadcastToAllWindows(IPC.APP.THEME_CHANGED),
    broadcastThemeChangedToAnnex: () => {},
    getBuiltinThemes: () => Object.values(BUILTIN_THEMES).map((t) => ({ id: t.id, name: t.name, type: t.type })),
    getPluginThemes: () => getPluginThemes(),
    getOrchestratorSettings: () => orchestratorSettings.getSettings(),
    getRegisteredProviders: () => getAllProviders().map((p) => ({ id: p.id, displayName: p.displayName })),
    updateOrchestratorSettingsChecked: (partial, isAvailable, precondition) =>
      orchestratorSettings.updateSettingsChecked(partial, isAvailable, precondition),
    isOrchestratorAvailable: async (id) => (await getProvider(id)?.checkAvailability())?.available === true,
    setOrchestratorHookServerEnabled: (orchestratorId, enabled, precondition) =>
      orchestratorSettings.setHookServerEnabled(orchestratorId, enabled, precondition),
    onOrchestratorHookServerChanged: (orchestratorId, enabled) => onOrchestratorHookServerChanged(orchestratorId, enabled),
    getHeadlessSettings: () => headlessSettings.getSettings(),
    updateHeadlessSettings: (fn, precondition) => headlessSettings.updateSettings(fn, precondition),
    getDefaultAccess: () => freeAgentSettings.getDefaultAccess(),
    setDefaultAccess: (level, precondition) => freeAgentSettings.setDefaultAccess(level, precondition),
    getOrchestrationSettings: () => orchestrationSettings.getSettings(),
    saveOrchestrationSettings: (settings, options) => orchestrationSettings.saveSettings(settings, options),
    broadcastOrchestrationSettingsChanged: (settings) => broadcastToAllWindows(IPC.APP.ORCHESTRATION_SETTINGS_CHANGED, settings),
    getSessionSettings: () => sessionSettings.getSettings(),
    updateSessionSettings: (fn, precondition) => sessionSettings.updateSettings(fn, precondition),
    getExperimentalSettingsForRenderer: () => experimentalSettings.getSettingsForRenderer(),
    isExperimentalSettingsUnreadable: () => experimentalSettings.savedSettingsUnreadable(),
    isPreviewEligible: () => isPreviewEligible(),
    listProjects: () => projectStore.list(),
    readUsageSummary: (days, options) => readUsageSummary(days, options),
    maskSyntheticQuotaView: (...args) => maskSyntheticQuotaView(...args),
    providerQuotaProjections: (...args) => providerQuotaProjections(...args),
    getAllSoundPacks: () => soundService.getAllSoundPacks(),
    deleteSoundPack: (packId, assertAuthorized) => soundService.deleteSoundPack(packId, assertAuthorized),
    getUpdateStatus: () => autoUpdateService.getStatus(),
    getUpdateSettings: () => autoUpdateService.getSettings(),
    getAppVersion: () => app.getVersion(),
    getSelfUpdateUnsupportedReason: () => autoUpdateService.getSelfUpdateUnsupportedReason(),
    isFeedbackEnabled: () => framebriar.isFeedbackEnabled(),
    getStoppedFeedbackStatus: () => stoppedFeedbackStatus(),
    getFeedbackStatus: () => framebriar.getFeedbackService().currentStatus(),
    connectFeedback: async (invitation, assertAuthorized) => {
      const fb = await import('./framebriar');
      const svc = fb.getFeedbackService();
      return assertAuthorized ? svc.connect(invitation, assertAuthorized) : svc.connect(invitation);
    },
    disconnectFeedback: async (assertAuthorized) => {
      const fb = await import('./framebriar');
      const svc = fb.getFeedbackService();
      return assertAuthorized ? svc.disconnect(assertAuthorized) : svc.disconnect();
    },
    releaseHeldFeedback: (releaseToken, assertAuthorized) =>
      assertAuthorized
        ? framebriar.getFeedbackService().releaseHeldReports(releaseToken, assertAuthorized)
        : framebriar.getFeedbackService().releaseHeldReports(releaseToken),
    clearHeldFeedback: (clearToken, assertAuthorized) =>
      assertAuthorized
        ? framebriar.getFeedbackService().clearHeldReports(clearToken, assertAuthorized)
        : framebriar.getFeedbackService().clearHeldReports(clearToken),
    recordSettingsChanged: (section) => settingsChanged(section),
    broadcastSnapshotRefresh: () => {},
  };
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const KNOWN_EXPERIMENTAL_KEYS = new Set<string>([
  ...REMOTE_APP_SETTING_DEFINITIONS
    .filter((d) => d.key.startsWith('experimental.'))
    .map((d) => d.key.slice('experimental.'.length)),
  ...PREVIEW_ONLY_EXPERIMENTAL_FLAGS,
  STRUCTURED_MODE_REMOVED_NOTICE_KEY,
  COPILOT_ACP_REMOVED_NOTICE_KEY,
  'dispatcher',
  'telemetry',
]);

const PATH_LIKE_RE = /(?:[A-Za-z]:\\[^\s"'`]+|\/(?:Users|home|var|tmp|private|etc|opt|Library|Applications|mnt|Volumes|root)\/[^\s"'`]+)/g;

function sanitizePublicErrorText(input: string, maxLength = 256): string {
  return redactSecretValues(input).replace(PATH_LIKE_RE, '<path>').slice(0, maxLength);
}

function scrubSubmittedSecret(input: string, secret: string): string {
  let out = input;
  const trimmed = secret.trim();
  if (secret) out = out.split(secret).join('<redacted>');
  if (trimmed && trimmed !== secret) out = out.split(trimmed).join('<redacted>');
  return out;
}

const refuse = (status: number, error: string, message?: string): AppParityReply => ({
  status,
  body: message !== undefined ? { error, message: sanitizePublicErrorText(message) } : { error },
});

const revoked = (): AppParityReply => refuse(403, 'authorization_revoked');
const committedRevoked = (error = 'settings_committed_connection_changed'): AppParityReply => ({
  status: 409,
  body: { error, committed: true },
  committed: true,
});
const committedSideEffectFailed = (): AppParityReply => ({
  status: 409,
  body: { error: 'settings_committed_side_effect_failed', committed: true },
  committed: true,
});
const committedReadbackUnavailable = (): AppParityReply => ({
  status: 409,
  body: { error: 'settings_committed_readback_unavailable', committed: true },
  committed: true,
});

function capJsonArray<T>(
  items: readonly T[],
  maxItems: number,
  maxBytes: number,
): { items: T[]; truncated: boolean } {
  const out: T[] = [];
  let bytes = 2; // []
  for (const item of items) {
    if (out.length >= maxItems) return { items: out, truncated: true };
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + (out.length > 0 ? 1 : 0);
    if (bytes + itemBytes > maxBytes) return { items: out, truncated: true };
    out.push(item);
    bytes += itemBytes;
  }
  return { items: out, truncated: false };
}

function sanitizeFeedbackStatus(raw: FeedbackStatus): FeedbackStatus {
  const storage = raw.storage.available === true
    ? { available: true as const }
    : {
      available: false as const,
      reason: sanitizePublicErrorText(String(raw.storage.reason ?? 'storage-unavailable'), MAX_FEEDBACK_STORAGE_REASON_LENGTH),
    };
  const outbox = raw.outbox;
  const releaseToken = typeof outbox.releaseToken === 'string'
    ? outbox.releaseToken.slice(0, MAX_FEEDBACK_HELD_TOKEN_LENGTH)
    : null;
  const clearToken = typeof outbox.clearToken === 'string'
    ? outbox.clearToken.slice(0, MAX_FEEDBACK_HELD_TOKEN_LENGTH)
    : null;
  return {
    started: raw.started === true,
    state: raw.state,
    connected: raw.connected === true,
    enrolled: raw.enrolled === true,
    canCapture: raw.canCapture === true,
    notice: raw.notice ?? null,
    expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt.slice(0, 64) : null,
    storage,
    outbox: {
      state: typeof outbox.state === 'string' ? outbox.state.slice(0, 64) : 'checking',
      pending: Number.isFinite(outbox.pending) && outbox.pending >= 0 ? outbox.pending : 0,
      blocked: Number.isFinite(outbox.blocked) && outbox.blocked >= 0 ? outbox.blocked : 0,
      ...(typeof outbox.correlationWaiting === 'number' && Number.isFinite(outbox.correlationWaiting) && outbox.correlationWaiting > 0
        ? { correlationWaiting: outbox.correlationWaiting }
        : {}),
      heldForEnrollment: Number.isFinite(outbox.heldForEnrollment) && outbox.heldForEnrollment >= 0 ? outbox.heldForEnrollment : 0,
      heldBytes: Number.isFinite(outbox.heldBytes) && outbox.heldBytes >= 0 ? outbox.heldBytes : 0,
      heldUnreadable: Number.isFinite(outbox.heldUnreadable) && outbox.heldUnreadable >= 0 ? outbox.heldUnreadable : 0,
      heldUnreadableBytes: Number.isFinite(outbox.heldUnreadableBytes) && outbox.heldUnreadableBytes >= 0 ? outbox.heldUnreadableBytes : 0,
      releaseToken,
      clearToken,
      bytes: Number.isFinite(outbox.bytes) && outbox.bytes >= 0 ? outbox.bytes : 0,
      maxItems: Number.isFinite(outbox.maxItems) && outbox.maxItems >= 0 ? outbox.maxItems : 0,
      maxBytes: Number.isFinite(outbox.maxBytes) && outbox.maxBytes >= 0 ? outbox.maxBytes : 0,
    },
    // Never forward host report ids over Annex.
    received: [],
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyBodyKeys(body: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(body).every((k) => allowed.has(k) && !FORBIDDEN_KEYS.has(k));
}

function hasOnlyParams(query: URLSearchParams, allowed: ReadonlySet<string>): boolean {
  for (const key of query.keys()) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function parseOptionalBoolParam(query: URLSearchParams, name: string): boolean | undefined | 'invalid' {
  const values = query.getAll(name);
  if (values.length === 0) return undefined;
  if (values.length > 1) return 'invalid';
  if (values[0] === 'true') return true;
  if (values[0] === 'false') return false;
  return 'invalid';
}

function hashValue(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function settingsFileRevision(raw: PeekedSettings): string | null {
  if (raw === 'unreadable') return null;
  return hashValue(raw);
}

function normalizeProjectKey(p: string): string {
  return process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
}

function deleteNormalizedProjectKeys(overrides: Record<string, unknown>, targetPath: string): void {
  const normalizedTarget = normalizeProjectKey(targetPath);
  for (const existingKey of Object.keys(overrides)) {
    if (normalizeProjectKey(existingKey) === normalizedTarget) {
      delete overrides[existingKey];
    }
  }
}

function safeHttpUrl(url: string | null | undefined): string | null {
  if (typeof url !== 'string' || !url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

function sanitizeSoundPack(pack: SoundPackInfo): SoundPackInfo {
  return {
    id: pack.id,
    name: redactSecretValues(pack.name),
    ...(pack.description !== undefined && { description: redactSecretValues(pack.description) }),
    ...(pack.author !== undefined && { author: redactSecretValues(pack.author) }),
    sounds: { ...pack.sounds },
    source: pack.source,
    ...(pack.pluginId !== undefined && { pluginId: pack.pluginId }),
  };
}

export function createAnnexAppParityHost(deps: AnnexAppParityDeps = getDefaultDeps()) {
  async function readLoggingSettings(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const raw = deps.peekSettings('logging-settings.json');
    const revision = settingsFileRevision(raw);
    if (revision === null) return refuse(409, 'settings_unreadable');
    const settings = deps.getLoggingSettings();
    if (!authorized()) return revoked();
    const body: RemoteLoggingSettingsResponse = { settings, revision };
    return { status: 200, body };
  }

  async function readLoggingNamespaces(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const rawNamespaces = deps.getLogNamespaces();
    if (!authorized()) return revoked();
    const { items: namespaces, truncated } = capJsonArray(
      rawNamespaces,
      MAX_LOG_NAMESPACES_RESPONSE,
      MAX_LOG_NAMESPACES_RESPONSE_BYTES,
    );
    const body: RemoteLoggingNamespacesResponse = truncated ? { namespaces, truncated: true } : { namespaces };
    return { status: 200, body };
  }

  async function saveLoggingSettings(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set([
      'expectedRevision',
      'enabled',
      'namespaces',
      'retention',
      'minLogLevel',
      'diagBudgetNoteDismissed',
    ]))) {
      return refuse(400, 'invalid_body');
    }
    if (!isValidAppParityRevision(rawBody.expectedRevision)) return refuse(400, 'invalid_body');
    const expectedRevision = rawBody.expectedRevision;

    let hasChange = false;
    let enabled: boolean | undefined;
    if ('enabled' in rawBody) {
      if (typeof rawBody.enabled !== 'boolean') return refuse(400, 'invalid_body');
      enabled = rawBody.enabled;
      hasChange = true;
    }
    let retention: LoggingSettings['retention'] | undefined;
    if ('retention' in rawBody) {
      if (!isValidLogRetention(rawBody.retention)) return refuse(400, 'invalid_body');
      retention = rawBody.retention;
      hasChange = true;
    }
    let minLogLevel: LoggingSettings['minLogLevel'] | undefined;
    if ('minLogLevel' in rawBody) {
      if (!isValidLogLevel(rawBody.minLogLevel)) return refuse(400, 'invalid_body');
      minLogLevel = rawBody.minLogLevel;
      hasChange = true;
    }
    let diagBudgetNoteDismissed: boolean | undefined;
    if ('diagBudgetNoteDismissed' in rawBody) {
      if (typeof rawBody.diagBudgetNoteDismissed !== 'boolean') return refuse(400, 'invalid_body');
      diagBudgetNoteDismissed = rawBody.diagBudgetNoteDismissed;
      hasChange = true;
    }
    let namespaces: Record<string, boolean> | undefined;
    if ('namespaces' in rawBody) {
      if (!isPlainRecord(rawBody.namespaces)) return refuse(400, 'invalid_body');
      const entries = Object.entries(rawBody.namespaces);
      if (entries.length > MAX_LOG_NAMESPACES_PATCH) return refuse(400, 'invalid_body');
      const validated: Record<string, boolean> = {};
      for (const [key, value] of entries) {
        if (FORBIDDEN_KEYS.has(key) || !isValidLogNamespace(key) || typeof value !== 'boolean') {
          return refuse(400, 'invalid_body');
        }
        validated[key] = value;
      }
      namespaces = validated;
      hasChange = true;
    }
    if (!hasChange) return refuse(400, 'invalid_body');

    const assertAllowedNamespaces = (savedNamespaces: Record<string, boolean> | undefined) => {
      if (!namespaces) return;
      const allowed = new Set<string>([
        ...deps.getLogNamespaces(),
        ...Object.keys(savedNamespaces ?? {}),
      ]);
      for (const key of Object.keys(namespaces)) {
        if (!allowed.has(key)) throw new AppParityRefusal(400, 'unknown_log_namespace');
      }
    };

    const checkPrecondition = () => {
      if (!authorized()) throw new AppParityRefusal(403, 'authorization_revoked');
      const raw = deps.peekSettings('logging-settings.json');
      const rev = settingsFileRevision(raw);
      if (rev === null) throw new AppParityRefusal(409, 'settings_unreadable');
      if (rev !== expectedRevision) throw new AppParityRefusal(409, 'settings_changed');
    };

    try {
      assertAllowedNamespaces(deps.getLoggingSettings().namespaces);
      checkPrecondition();
      const precondition: SettingsCommitPrecondition = { prepare: async () => {}, check: checkPrecondition };
      await deps.updateLoggingSettings((current) => {
        assertAllowedNamespaces(current.namespaces);
        return {
          ...current,
          ...(enabled !== undefined && { enabled }),
          ...(retention !== undefined && { retention }),
          ...(minLogLevel !== undefined && { minLogLevel }),
          ...(diagBudgetNoteDismissed !== undefined && { diagBudgetNoteDismissed }),
          ...(namespaces !== undefined && { namespaces: { ...current.namespaces, ...namespaces } }),
        };
      }, precondition);
    } catch (err) {
      if (err instanceof AppParityRefusal) return refuse(err.status, err.code);
      throw err;
    }

    try {
      deps.recordSettingsChanged('logging');
      await deps.syncLocalRecording();
    } catch {
      // telemetry-exempt: settings already committed to disk; report committed state rather than 500.
      return { status: 409, body: { error: 'settings_committed_sync_failed', committed: true }, committed: true };
    }

    if (!authorized()) {
      return committedRevoked();
    }
    const nextRaw = deps.peekSettings('logging-settings.json');
    const nextRevision = settingsFileRevision(nextRaw);
    if (nextRevision === null) return committedReadbackUnavailable();
    const body: RemoteLoggingSettingsResponse = {
      settings: deps.getLoggingSettings(),
      revision: nextRevision,
    };
    if (!authorized()) return committedRevoked();
    return { status: 200, body, committed: true };
  }

  async function readTheme(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const raw = deps.peekSettings('theme-settings.json');
    const revision = settingsFileRevision(raw);
    if (revision === null) return refuse(409, 'settings_unreadable');
    const settings = deps.getThemeSettings();
    const { items: availableThemes, truncated } = capJsonArray(
      buildAvailableThemes(),
      MAX_AVAILABLE_THEMES_RESPONSE,
      MAX_AVAILABLE_THEMES_RESPONSE_BYTES,
    );
    if (!authorized()) return revoked();
    const body: RemoteThemeResponse = {
      settings: { themeId: settings.themeId },
      availableThemes,
      revision,
      ...(truncated && { truncated: true as const }),
    };
    return { status: 200, body };
  }

  async function readOrchestratorSettings(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const raw = deps.peekSettings('orchestrator-settings.json');
    const revision = settingsFileRevision(raw);
    if (revision === null) return refuse(409, 'settings_unreadable');
    const settings = deps.getOrchestratorSettings();
    const registeredProviders = deps.getRegisteredProviders().map((p) => ({ id: p.id, displayName: p.displayName }));
    if (!authorized()) return revoked();
    const body: RemoteOrchestratorSettingsResponse = {
      settings: {
        enabled: [...(settings.enabled ?? [])],
        ...(settings.hookServerEnabled !== undefined && { hookServerEnabled: { ...settings.hookServerEnabled } }),
        ...(settings.autoDetected !== undefined && { autoDetected: settings.autoDetected }),
      },
      registeredProviders,
      revision,
    };
    return { status: 200, body };
  }

  async function readHeadlessSettings(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const raw = deps.peekSettings('headless-settings.json');
    const revision = settingsFileRevision(raw);
    if (revision === null) return refuse(409, 'settings_unreadable');
    const settings = deps.getHeadlessSettings();
    const projects = await deps.listProjects();
    if (!authorized()) return revoked();
    const pathToId = new Map(projects.map((p) => [normalizeProjectKey(p.path), p.id] as const));
    const projectOverridesById: Record<string, SpawnMode> = {};
    if (settings.projectOverrides) {
      for (const [projectPath, mode] of Object.entries(settings.projectOverrides)) {
        const id = pathToId.get(normalizeProjectKey(projectPath));
        if (id && (mode === 'headless' || mode === 'interactive')) {
          projectOverridesById[id] = mode;
        }
      }
    }
    const defaultMode: SpawnMode = settings.defaultMode ?? (settings.enabled !== false ? 'headless' : 'interactive');
    const body: RemoteHeadlessSettingsResponse = {
      defaultMode,
      ...(settings.enabled !== undefined && { enabled: settings.enabled }),
      projectOverridesById,
      revision,
    };
    return { status: 200, body };
  }

  async function readOrchestrationSettings(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const raw = deps.peekSettings('orchestration-settings.json');
    const revision = settingsFileRevision(raw);
    if (revision === null) return refuse(409, 'settings_unreadable');
    const settings = deps.getOrchestrationSettings();
    if (!authorized()) return revoked();
    const body: RemoteOrchestrationSettingsResponse = {
      settings: {
        globalHelperCap: settings.globalHelperCap,
        ...(settings.controllerHelperCap !== undefined && { controllerHelperCap: settings.controllerHelperCap }),
        ...(settings.helperPresets !== undefined && { helperPresets: settings.helperPresets }),
        ...(settings.helperPresetsRevision !== undefined && { helperPresetsRevision: settings.helperPresetsRevision }),
        ...(settings.autoHelpers !== undefined && { autoHelpers: settings.autoHelpers }),
        ...(settings.copilotAuto !== undefined && { copilotAuto: settings.copilotAuto }),
        ...(settings.helperAutoBudget !== undefined && { helperAutoBudget: settings.helperAutoBudget }),
        ...(settings.helperAutoRules !== undefined && { helperAutoRules: settings.helperAutoRules }),
      },
      revision,
    };
    return { status: 200, body };
  }

  async function readSessionSettings(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const raw = deps.peekSettings('session-settings.json');
    const revision = settingsFileRevision(raw);
    if (revision === null) return refuse(409, 'settings_unreadable');
    const settings = deps.getSessionSettings();
    const projects = await deps.listProjects();
    if (!authorized()) return revoked();
    const pathToId = new Map(projects.map((p) => [normalizeProjectKey(p.path), p.id] as const));
    const projectOverridesById: Record<string, boolean> = {};
    if (settings.projectOverrides) {
      for (const [projectPath, prompt] of Object.entries(settings.projectOverrides)) {
        const id = pathToId.get(normalizeProjectKey(projectPath));
        if (id && typeof prompt === 'boolean') {
          projectOverridesById[id] = prompt;
        }
      }
    }
    const body: RemoteSessionSettingsResponse = {
      promptForName: settings.promptForName === true,
      projectOverridesById,
      revision,
    };
    return { status: 200, body };
  }

  async function readExperimentalSettings(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const raw = deps.peekSettings('experimental-settings.json');
    const unreadable = deps.isExperimentalSettingsUnreadable();
    const previewEligible = deps.isPreviewEligible();
    const all = deps.getExperimentalSettingsForRenderer();
    const settings: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(all)) {
      if (KNOWN_EXPERIMENTAL_KEYS.has(key) && typeof value === 'boolean') {
        settings[key] = value;
      }
    }
    if (!authorized()) return revoked();
    const body: RemoteExperimentalSettingsResponse = {
      settings,
      unreadable,
      previewEligible,
      revision: hashValue([raw, unreadable, previewEligible]),
    };
    return { status: 200, body };
  }

  async function readUsageSummaryRoute(query: URLSearchParams, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!hasOnlyParams(query, new Set(['days', 'refreshQuota']))) return refuse(400, 'invalid_query');
    const daysValues = query.getAll('days');
    if (daysValues.length !== 1 || !/^\d+$/.test(daysValues[0])) return refuse(400, 'invalid_query');
    const daysNum = Number(daysValues[0]);
    if (!(USAGE_SUMMARY_DAYS as readonly number[]).includes(daysNum)) return refuse(400, 'invalid_query');
    const refreshQuota = parseOptionalBoolParam(query, 'refreshQuota');
    if (refreshQuota === 'invalid') return refuse(400, 'invalid_query');

    const raw = refreshQuota === true
      ? await deps.readUsageSummary(daysNum as UsageSummaryDays, { refreshQuota: true })
      : await deps.readUsageSummary(daysNum as UsageSummaryDays);
    if (!authorized()) return revoked();
    const providers = raw.providers.map(({ projections: _unmasked, ...provider }) => {
      if (provider.quota === undefined) return provider;
      const quota = deps.maskSyntheticQuotaView(provider.id, provider.quota);
      // Again from the masked view: the host's were made from the reading as it is.
      const projections = deps.providerQuotaProjections(provider.id, quota);
      return { ...provider, quota, ...(Object.keys(projections).length > 0 && { projections }) };
    });
    const body: UsageSummary = { ...raw, providers };
    return { status: 200, body };
  }

  async function readSoundPacks(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const rawPacks = await deps.getAllSoundPacks();
    if (!authorized()) return revoked();
    const { items: packs, truncated } = capJsonArray(
      rawPacks.map(sanitizeSoundPack),
      MAX_SOUND_PACKS_RESPONSE,
      MAX_SOUND_PACKS_RESPONSE_BYTES,
    );
    const body: RemoteSoundPacksResponse = truncated ? { packs, truncated: true } : { packs };
    return { status: 200, body };
  }

  async function readUpdateStatus(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const status = deps.getUpdateStatus();
    const settings = deps.getUpdateSettings();
    const unsupportedReason = deps.getSelfUpdateUnsupportedReason();
    const publicError = status.error
      ? APP_UPDATE_FAILURE_MESSAGES[status.errorCategory ?? 'check']
      : null;
    if (!authorized()) return revoked();
    const body: RemoteUpdateStatusResponse = {
      state: status.state,
      currentVersion: deps.getAppVersion(),
      availableVersion: status.availableVersion ?? null,
      releaseNotes: status.releaseNotes !== null ? redactSecretValues(status.releaseNotes) : null,
      releaseMessage: status.releaseMessage !== null ? redactSecretValues(status.releaseMessage) : null,
      downloadProgress: Math.max(0, Math.min(100, Number.isFinite(status.downloadProgress) ? status.downloadProgress : 0)),
      ...(status.errorCategory !== undefined && { errorCategory: status.errorCategory }),
      error: publicError,
      artifactUrl: safeHttpUrl(status.artifactUrl),
      applyAttempted: status.applyAttempted === true,
      lastCheck: typeof settings.lastCheck === 'string' ? settings.lastCheck : null,
      unsupportedReason,
    };
    return { status: 200, body };
  }

  function buildAvailableThemes(): RemoteThemeSummary[] {
    const seen = new Set<string>();
    const availableThemes: RemoteThemeSummary[] = [];
    for (const t of deps.getBuiltinThemes()) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      availableThemes.push({ id: t.id, name: t.name, type: t.type, source: 'builtin' });
    }
    for (const t of deps.getPluginThemes()) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      availableThemes.push({ id: t.id, name: redactSecretValues(t.name), type: t.type, source: 'plugin' });
    }
    return availableThemes;
  }

  function makeRevisionPrecondition(filename: string, expectedRevision: string, authorized: () => boolean): SettingsCommitPrecondition {
    const check = () => {
      if (!authorized()) throw new AppParityRefusal(403, 'authorization_revoked');
      const raw = deps.peekSettings(filename);
      const rev = settingsFileRevision(raw);
      if (rev === null) throw new AppParityRefusal(409, 'settings_unreadable');
      if (rev !== expectedRevision) throw new AppParityRefusal(409, 'settings_changed');
    };
    return { prepare: async () => {}, check };
  }

  async function finishCommittedRead(
    read: () => Promise<AppParityReply>,
    authorized: () => boolean,
  ): Promise<AppParityReply> {
    if (!authorized()) return committedRevoked();
    let reply: AppParityReply;
    try {
      reply = await read();
    } catch {
      // telemetry-exempt: write already committed to disk; report committed state rather than 500.
      return !authorized() ? committedRevoked() : committedReadbackUnavailable();
    }
    if (!authorized()) return committedRevoked();
    if (reply.status !== 200) return committedReadbackUnavailable();
    return { ...reply, committed: true };
  }

  async function saveTheme(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['expectedRevision', 'themeId']))) {
      return refuse(400, 'invalid_body');
    }
    if (!isValidAppParityRevision(rawBody.expectedRevision) || !isValidThemeIdInput(rawBody.themeId)) {
      return refuse(400, 'invalid_body');
    }
    const { expectedRevision, themeId } = rawBody;
    const availableThemes = buildAvailableThemes();
    if (!availableThemes.some((t) => t.id === themeId)) {
      return refuse(400, 'invalid_theme', 'Theme is not installed on this computer.');
    }

    const precondition = makeRevisionPrecondition('theme-settings.json', expectedRevision, authorized);
    try {
      precondition.check();
      await deps.updateThemeSettings((current) => ({ ...current, themeId }), precondition);
    } catch (err) {
      if (err instanceof AppParityRefusal) {
        return err.message !== err.code
          ? refuse(err.status, err.code, err.message)
          : refuse(err.status, err.code);
      }
      throw err;
    }

    try {
      deps.recordThemeChanged(themeId);
      deps.broadcastThemeChangedToWindows();
      deps.broadcastThemeChangedToAnnex();
    } catch {
      // telemetry-exempt: theme already committed to disk; report committed state rather than 500.
      return committedSideEffectFailed();
    }

    return finishCommittedRead(() => readTheme(() => true), authorized);
  }

  async function saveOrchestratorSettings(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['expectedRevision', 'enabled']))) {
      return refuse(400, 'invalid_body');
    }
    if (!isValidAppParityRevision(rawBody.expectedRevision)) return refuse(400, 'invalid_body');
    const expectedRevision = rawBody.expectedRevision;

    if (!Array.isArray(rawBody.enabled) || rawBody.enabled.length > MAX_ORCHESTRATOR_ENTRIES) {
      return refuse(400, 'invalid_body');
    }
    const registeredIds = new Set(deps.getRegisteredProviders().map((p) => p.id));
    const savedEnabled = new Set(deps.getOrchestratorSettings().enabled ?? []);
    const enabledList: string[] = [];
    const seen = new Set<string>();
    for (const item of rawBody.enabled) {
      if (!isValidOrchestratorId(item)) return refuse(400, 'invalid_body');
      if (!registeredIds.has(item) && !savedEnabled.has(item)) return refuse(400, 'unknown_orchestrator');
      if (!seen.has(item)) {
        seen.add(item);
        enabledList.push(item);
      }
    }

    const precondition = makeRevisionPrecondition('orchestrator-settings.json', expectedRevision, authorized);
    try {
      precondition.check();
      await deps.updateOrchestratorSettingsChecked({ enabled: enabledList }, deps.isOrchestratorAvailable, precondition);
    } catch (err) {
      if (err instanceof AppParityRefusal) return refuse(err.status, err.code);
      if (err instanceof orchestratorSettings.LastAvailableCliError) {
        return refuse(409, 'last_available_cli', 'At least one installed CLI must stay turned on.');
      }
      throw err;
    }

    try {
      deps.recordSettingsChanged('orchestrators');
      deps.broadcastSnapshotRefresh();
    } catch {
      // telemetry-exempt: settings already committed to disk; report committed state rather than 500.
      return committedSideEffectFailed();
    }

    return finishCommittedRead(() => readOrchestratorSettings(() => true), authorized);
  }

  async function setOrchestratorHookServer(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['expectedRevision', 'orchestratorId', 'enabled']))) {
      return refuse(400, 'invalid_body');
    }
    if (!isValidAppParityRevision(rawBody.expectedRevision)
      || !isValidOrchestratorId(rawBody.orchestratorId)
      || typeof rawBody.enabled !== 'boolean') {
      return refuse(400, 'invalid_body');
    }
    const { expectedRevision, orchestratorId, enabled } = rawBody;
    const registeredIds = new Set(deps.getRegisteredProviders().map((p) => p.id));
    if (!registeredIds.has(orchestratorId)) {
      return refuse(400, 'unknown_orchestrator');
    }
    const precondition = makeRevisionPrecondition('orchestrator-settings.json', expectedRevision, authorized);
    try {
      precondition.check();
      await deps.setOrchestratorHookServerEnabled(orchestratorId, enabled, precondition);
    } catch (err) {
      if (err instanceof AppParityRefusal) return refuse(err.status, err.code);
      throw err;
    }

    try {
      await deps.onOrchestratorHookServerChanged(orchestratorId, enabled);
    } catch {
      // telemetry-exempt: preference already committed to disk; report committed state rather than 500.
      return committedSideEffectFailed();
    }

    return finishCommittedRead(() => readOrchestratorSettings(() => true), authorized);
  }

  async function saveHeadlessSettings(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['expectedRevision', 'defaultMode', 'projectOverridesById']))) {
      return refuse(400, 'invalid_body');
    }
    if (!isValidAppParityRevision(rawBody.expectedRevision)) return refuse(400, 'invalid_body');
    const expectedRevision = rawBody.expectedRevision;

    let hasChange = false;
    let defaultMode: SpawnMode | undefined;
    if ('defaultMode' in rawBody) {
      if (rawBody.defaultMode !== 'headless' && rawBody.defaultMode !== 'interactive') {
        return refuse(400, 'invalid_body');
      }
      defaultMode = rawBody.defaultMode;
      hasChange = true;
    }
    let overrideEntries: Array<[string, SpawnMode | null]> | undefined;
    if ('projectOverridesById' in rawBody) {
      if (!isPlainRecord(rawBody.projectOverridesById)) return refuse(400, 'invalid_body');
      const entries = Object.entries(rawBody.projectOverridesById);
      if (entries.length > MAX_PROJECT_OVERRIDES_PATCH) return refuse(400, 'invalid_body');
      const validated: Array<[string, SpawnMode | null]> = [];
      for (const [projectId, mode] of entries) {
        if (FORBIDDEN_KEYS.has(projectId) || !isValidParityId(projectId)) return refuse(400, 'invalid_id');
        if (mode !== null && mode !== 'headless' && mode !== 'interactive') return refuse(400, 'invalid_body');
        validated.push([projectId, mode as SpawnMode | null]);
      }
      overrideEntries = validated;
      hasChange = true;
    }
    if (!hasChange) return refuse(400, 'invalid_body');

    const resolvedOverrides = new Map<string, SpawnMode | null>();
    if (overrideEntries && overrideEntries.length > 0) {
      const projects = await deps.listProjects();
      if (!authorized()) return revoked();
      const byId = new Map(projects.map((p) => [p.id, p.path] as const));
      for (const [projectId, mode] of overrideEntries) {
        const projectPath = byId.get(projectId);
        if (!projectPath) return refuse(404, 'project_not_found');
        resolvedOverrides.set(projectPath, mode);
      }
    }

    const precondition = makeRevisionPrecondition('headless-settings.json', expectedRevision, authorized);
    try {
      precondition.check();
      await deps.updateHeadlessSettings((current) => {
        const nextOverrides = current.projectOverrides ? { ...current.projectOverrides } : {};
        for (const [projectPath, mode] of resolvedOverrides) {
          deleteNormalizedProjectKeys(nextOverrides, projectPath);
          if (mode !== null) nextOverrides[projectPath] = mode;
        }
        return {
          ...current,
          ...(defaultMode !== undefined && { defaultMode }),
          ...(resolvedOverrides.size > 0 && { projectOverrides: nextOverrides }),
        };
      }, precondition);
    } catch (err) {
      if (err instanceof AppParityRefusal) return refuse(err.status, err.code);
      throw err;
    }

    try {
      deps.recordSettingsChanged('headless');
    } catch {
      // telemetry-exempt: settings already committed to disk; report committed state rather than 500.
      return committedSideEffectFailed();
    }

    return finishCommittedRead(() => readHeadlessSettings(() => true), authorized);
  }

  async function readDefaultAccess(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const raw = deps.peekSettings('free-agent-settings.json');
    const revision = settingsFileRevision(raw);
    if (revision === null) return refuse(409, 'settings_unreadable');
    const level = deps.getDefaultAccess();
    if (!authorized()) return revoked();
    const body: RemoteDefaultAccessResponse = { level, revision };
    return { status: 200, body };
  }

  async function setDefaultAccess(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['expectedRevision', 'level']))) {
      return refuse(400, 'invalid_body');
    }
    if (!isValidAppParityRevision(rawBody.expectedRevision) || !isAccessLevel(rawBody.level)) {
      return refuse(400, 'invalid_body');
    }
    const { expectedRevision, level } = rawBody;
    const precondition = makeRevisionPrecondition('free-agent-settings.json', expectedRevision, authorized);
    try {
      precondition.check();
      await deps.setDefaultAccess(level, precondition);
    } catch (err) {
      if (err instanceof AppParityRefusal) return refuse(err.status, err.code);
      throw err;
    }

    try {
      deps.recordSettingsChanged('free_agent');
      deps.broadcastSnapshotRefresh();
    } catch {
      // telemetry-exempt: settings already committed to disk; report committed state rather than 500.
      return committedSideEffectFailed();
    }

    return finishCommittedRead(() => readDefaultAccess(() => true), authorized);
  }

  async function saveOrchestrationSettings(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['expectedRevision', 'globalHelperCap', 'controllerHelperCap']))) {
      return refuse(400, 'invalid_body');
    }
    if (!isValidAppParityRevision(rawBody.expectedRevision)) return refuse(400, 'invalid_body');
    const cap = rawBody.globalHelperCap;
    if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 1 || cap > MAX_HELPER_LIMIT) {
      return refuse(400, 'invalid_body');
    }
    let controllerCap: number | undefined;
    if ('controllerHelperCap' in rawBody) {
      if (typeof rawBody.controllerHelperCap !== 'number'
        || !Number.isInteger(rawBody.controllerHelperCap)
        || rawBody.controllerHelperCap < 1
        || rawBody.controllerHelperCap > MAX_HELPER_LIMIT) {
        return refuse(400, 'invalid_body');
      }
      controllerCap = rawBody.controllerHelperCap;
    }

    const precondition = makeRevisionPrecondition('orchestration-settings.json', rawBody.expectedRevision, authorized);
    try {
      precondition.check();
      await deps.saveOrchestrationSettings(
        { globalHelperCap: cap, ...(controllerCap !== undefined && { controllerHelperCap: controllerCap }) },
        { precondition },
      );
    } catch (err) {
      if (err instanceof AppParityRefusal) return refuse(err.status, err.code);
      throw err;
    }

    try {
      deps.recordSettingsChanged('orchestration');
      deps.broadcastOrchestrationSettingsChanged(deps.getOrchestrationSettings());
      deps.broadcastSnapshotRefresh();
    } catch {
      // telemetry-exempt: settings already committed to disk; report committed state rather than 500.
      return committedSideEffectFailed();
    }

    return finishCommittedRead(() => readOrchestrationSettings(() => true), authorized);
  }

  async function saveSessionSettings(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['expectedRevision', 'promptForName', 'projectOverridesById']))) {
      return refuse(400, 'invalid_body');
    }
    if (!isValidAppParityRevision(rawBody.expectedRevision)) return refuse(400, 'invalid_body');
    const expectedRevision = rawBody.expectedRevision;

    let hasChange = false;
    let promptForName: boolean | undefined;
    if ('promptForName' in rawBody) {
      if (typeof rawBody.promptForName !== 'boolean') return refuse(400, 'invalid_body');
      promptForName = rawBody.promptForName;
      hasChange = true;
    }
    let overrideEntries: Array<[string, boolean | null]> | undefined;
    if ('projectOverridesById' in rawBody) {
      if (!isPlainRecord(rawBody.projectOverridesById)) return refuse(400, 'invalid_body');
      const entries = Object.entries(rawBody.projectOverridesById);
      if (entries.length > MAX_PROJECT_OVERRIDES_PATCH) return refuse(400, 'invalid_body');
      const validated: Array<[string, boolean | null]> = [];
      for (const [projectId, val] of entries) {
        if (FORBIDDEN_KEYS.has(projectId) || !isValidParityId(projectId)) return refuse(400, 'invalid_id');
        if (val !== null && typeof val !== 'boolean') return refuse(400, 'invalid_body');
        validated.push([projectId, val as boolean | null]);
      }
      overrideEntries = validated;
      hasChange = true;
    }
    if (!hasChange) return refuse(400, 'invalid_body');

    const resolvedOverrides = new Map<string, boolean | null>();
    if (overrideEntries && overrideEntries.length > 0) {
      const projects = await deps.listProjects();
      if (!authorized()) return revoked();
      const byId = new Map(projects.map((p) => [p.id, p.path] as const));
      for (const [projectId, val] of overrideEntries) {
        const projectPath = byId.get(projectId);
        if (!projectPath) return refuse(404, 'project_not_found');
        resolvedOverrides.set(projectPath, val);
      }
    }

    const precondition = makeRevisionPrecondition('session-settings.json', expectedRevision, authorized);
    try {
      precondition.check();
      await deps.updateSessionSettings((current) => {
        const nextOverrides = current.projectOverrides ? { ...current.projectOverrides } : {};
        for (const [projectPath, val] of resolvedOverrides) {
          deleteNormalizedProjectKeys(nextOverrides, projectPath);
          if (val !== null) nextOverrides[projectPath] = val;
        }
        return {
          ...current,
          ...(promptForName !== undefined && { promptForName }),
          ...(resolvedOverrides.size > 0 && { projectOverrides: nextOverrides }),
        };
      }, precondition);
    } catch (err) {
      if (err instanceof AppParityRefusal) return refuse(err.status, err.code);
      throw err;
    }

    try {
      deps.recordSettingsChanged('session');
    } catch {
      // telemetry-exempt: settings already committed to disk; report committed state rather than 500.
      return committedSideEffectFailed();
    }

    return finishCommittedRead(() => readSessionSettings(() => true), authorized);
  }

  async function readFeedbackStatus(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!deps.isFeedbackEnabled()) {
      const status = sanitizeFeedbackStatus(deps.getStoppedFeedbackStatus());
      if (!authorized()) return revoked();
      return { status: 200, body: status };
    }
    const status = await deps.getFeedbackStatus();
    if (!authorized()) return revoked();
    return { status: 200, body: sanitizeFeedbackStatus(status) };
  }

  async function connectFeedback(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['invitation']))) {
      return refuse(400, 'invalid_body');
    }
    if (!isValidFeedbackInvitation(rawBody.invitation)) {
      return refuse(400, 'invalid_body');
    }
    const invitation = rawBody.invitation;
    if (!deps.isFeedbackEnabled()) {
      return refuse(409, 'feedback_stopped', 'Clubhouse is quitting.');
    }
    if (!authorized()) return revoked();

    let passedPreCommitCheck = false;
    let result: FeedbackConnectResult;
    try {
      result = await deps.connectFeedback(invitation, () => {
        if (!authorized()) throw new AppParityRefusal(403, 'authorization_revoked');
        passedPreCommitCheck = true;
      });
    } catch (err) {
      // telemetry-exempt: FeedbackService records failures; map to closed 403/409 refusal without leaking invitation, secrets or paths.
      if (err instanceof AppParityRefusal) return refuse(err.status, err.code);
      if (!authorized()) {
        return (err as { committed?: unknown } | null)?.committed === true
          ? committedRevoked('feedback_committed_connection_changed')
          : revoked();
      }
      const scrubbed = err instanceof Error && err.message ? scrubSubmittedSecret(err.message, invitation) : undefined;
      return scrubbed
        ? refuse(409, 'feedback_connect_failed', scrubbed)
        : refuse(409, 'feedback_connect_failed');
    }

    const validInviteShape = /^[A-Za-z0-9_-]{43}$/.test(invitation.trim());
    const committed = result.connected === true
      || (passedPreCommitCheck && validInviteShape && (
        result.status.notice === 'access-required'
        || result.status.notice === 'connection-uncertain'
        || result.status.notice === 'enrollment-response-rejected'
      ));
    if (!authorized()) {
      return committed
        ? committedRevoked('feedback_committed_connection_changed')
        : revoked();
    }
    const body: FeedbackConnectResult = {
      connected: result.connected === true,
      status: sanitizeFeedbackStatus(result.status),
    };
    return committed ? { status: 200, body, committed: true } : { status: 200, body };
  }

  async function disconnectFeedback(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || Object.keys(rawBody).length > 0) {
      return refuse(400, 'invalid_body');
    }
    if (!deps.isFeedbackEnabled()) {
      return refuse(409, 'feedback_stopped', 'Clubhouse is quitting.');
    }
    if (!authorized()) return revoked();

    let result: FeedbackDisconnectResult;
    try {
      result = await deps.disconnectFeedback(() => {
        if (!authorized()) throw new AppParityRefusal(403, 'authorization_revoked');
      });
    } catch (err) {
      // telemetry-exempt: FeedbackService records failures; map to closed 403/409 refusal without leaking secrets or paths.
      if (err instanceof AppParityRefusal) return refuse(err.status, err.code);
      if (!authorized()) {
        return (err as { committed?: unknown } | null)?.committed === true
          ? committedRevoked('feedback_committed_connection_changed')
          : revoked();
      }
      return err instanceof Error && err.message
        ? refuse(409, 'feedback_disconnect_failed', err.message)
        : refuse(409, 'feedback_disconnect_failed');
    }

    const committed = result.forgotten === true;
    if (!authorized()) {
      return committed
        ? committedRevoked('feedback_committed_connection_changed')
        : revoked();
    }
    const body: FeedbackDisconnectResult = {
      forgotten: result.forgotten === true,
      revoked: typeof result.revoked === 'boolean' ? result.revoked : null,
      status: sanitizeFeedbackStatus(result.status),
    };
    return committed ? { status: 200, body, committed: true } : { status: 200, body };
  }

  async function releaseHeldFeedback(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['releaseToken']))) {
      return refuse(400, 'invalid_body');
    }
    if (!isValidFeedbackHeldToken(rawBody.releaseToken)) {
      return refuse(400, 'invalid_body');
    }
    const releaseToken = rawBody.releaseToken;
    if (!deps.isFeedbackEnabled()) {
      return refuse(409, 'feedback_stopped', 'Clubhouse is quitting.');
    }
    if (!authorized()) return revoked();

    let result: FeedbackHeldReleaseResult;
    try {
      result = await deps.releaseHeldFeedback(releaseToken, () => {
        if (!authorized()) throw new AppParityRefusal(403, 'authorization_revoked');
      });
    } catch (err) {
      // telemetry-exempt: FeedbackService records failures; map to closed 403/409 refusal without leaking secrets or paths.
      if (err instanceof AppParityRefusal) return refuse(err.status, err.code);
      if (!authorized()) {
        return (err as { committed?: unknown } | null)?.committed === true
          ? committedRevoked('feedback_committed_connection_changed')
          : revoked();
      }
      return err instanceof Error && err.message
        ? refuse(409, 'feedback_release_held_failed', err.message)
        : refuse(409, 'feedback_release_held_failed');
    }

    const committed = result.released > 0;
    if (!authorized()) {
      return committed
        ? committedRevoked('feedback_committed_connection_changed')
        : revoked();
    }
    const body: FeedbackHeldReleaseResult = {
      released: result.released,
      remaining: result.remaining,
      failed: result.failed,
      ...(result.code !== undefined && { code: result.code }),
      status: sanitizeFeedbackStatus(result.status),
    };
    return committed ? { status: 200, body, committed: true } : { status: 200, body };
  }

  async function clearHeldFeedback(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['clearToken']))) {
      return refuse(400, 'invalid_body');
    }
    if (!isValidFeedbackHeldToken(rawBody.clearToken)) {
      return refuse(400, 'invalid_body');
    }
    const clearToken = rawBody.clearToken;
    if (!deps.isFeedbackEnabled()) {
      return refuse(409, 'feedback_stopped', 'Clubhouse is quitting.');
    }
    if (!authorized()) return revoked();

    let result: FeedbackHeldClearResult;
    try {
      result = await deps.clearHeldFeedback(clearToken, () => {
        if (!authorized()) throw new AppParityRefusal(403, 'authorization_revoked');
      });
    } catch (err) {
      // telemetry-exempt: FeedbackService records failures; map to closed 403/409 refusal without leaking secrets or paths.
      if (err instanceof AppParityRefusal) return refuse(err.status, err.code);
      if (!authorized()) {
        return (err as { committed?: unknown } | null)?.committed === true
          ? committedRevoked('feedback_committed_connection_changed')
          : revoked();
      }
      return err instanceof Error && err.message
        ? refuse(409, 'feedback_clear_held_failed', err.message)
        : refuse(409, 'feedback_clear_held_failed');
    }

    const committed = result.cleared > 0;
    if (!authorized()) {
      return committed
        ? committedRevoked('feedback_committed_connection_changed')
        : revoked();
    }
    const body: FeedbackHeldClearResult = {
      cleared: result.cleared,
      remaining: result.remaining,
      failed: result.failed,
      ...(result.code !== undefined && { code: result.code }),
      status: sanitizeFeedbackStatus(result.status),
    };
    return committed ? { status: 200, body, committed: true } : { status: 200, body };
  }

  async function deleteSoundPack(packIdRaw: string, rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    let packId: string;
    try {
      packId = decodeURIComponent(packIdRaw);
    } catch {
      return refuse(400, 'invalid_id');
    }
    if (!isValidSoundPackId(packId)) return refuse(400, 'invalid_id');
    if (packId.startsWith('plugin:')) {
      return refuse(400, 'plugin_pack_not_deletable', 'Plugin sound packs cannot be deleted here.');
    }
    if (rawBody !== undefined && (!isPlainRecord(rawBody) || Object.keys(rawBody).length > 0)) {
      return refuse(400, 'invalid_body');
    }

    let deleted: boolean;
    try {
      deleted = await deps.deleteSoundPack(packId, () => {
        if (!authorized()) throw new AppParityRefusal(403, 'authorization_revoked');
      });
    } catch (err) {
      if (err instanceof AppParityRefusal) return refuse(err.status, err.code);
      if (err instanceof SoundPackNotPublishedError) {
        return refuse(409, 'sound_pack_busy', 'Wait for the active sound pack import to finish before deleting.');
      }
      throw err;
    }

    if (!deleted) {
      if (!authorized()) return revoked();
      return refuse(404, 'sound_pack_not_found');
    }
    if (!authorized()) {
      return committedRevoked();
    }
    const body: RemoteDeleteSoundPackResponse = { deleted: true, packId };
    return { status: 200, body, committed: true };
  }

  return {
    readLoggingSettings,
    readLoggingNamespaces,
    saveLoggingSettings,
    readTheme,
    saveTheme,
    readOrchestratorSettings,
    saveOrchestratorSettings,
    setOrchestratorHookServer,
    readHeadlessSettings,
    saveHeadlessSettings,
    readDefaultAccess,
    setDefaultAccess,
    readOrchestrationSettings,
    saveOrchestrationSettings,
    readSessionSettings,
    saveSessionSettings,
    readExperimentalSettings,
    readUsageSummary: readUsageSummaryRoute,
    readSoundPacks,
    deleteSoundPack,
    readUpdateStatus,
    readFeedbackStatus,
    connectFeedback,
    disconnectFeedback,
    releaseHeldFeedback,
    clearHeldFeedback,
  };
}

export function createDefaultAnnexAppParityHost(callbacks: {
  broadcastSnapshotRefresh: () => void;
  broadcastThemeChanged: () => void;
}) {
  return createAnnexAppParityHost({
    ...getDefaultDeps(),
    broadcastSnapshotRefresh: callbacks.broadcastSnapshotRefresh,
    broadcastThemeChangedToAnnex: callbacks.broadcastThemeChanged,
  });
}
