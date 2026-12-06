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
import { APP_UPDATE_FAILURE_MESSAGES } from '../../shared/app-update';
import { canonical } from '../../shared/canonical';
import { listLogNamespaces } from '../../shared/log-namespaces';
import {
  isValidAppParityRevision,
  isValidLogLevel,
  isValidLogNamespace,
  isValidLogRetention,
  MAX_LOG_NAMESPACES_PATCH,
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
import { getDiagNamespaces } from '../telemetry/diag';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { settingsChanged } from '../telemetry/feature-events';
import { syncLocalRecording } from '../telemetry/local-control';
import * as autoUpdateService from './auto-update-service';
import * as experimentalSettings from './experimental-settings';
import * as headlessSettings from './headless-settings';
import * as logSettings from './log-settings';
import * as orchestrationSettings from './orchestration-settings';
import * as orchestratorSettings from './orchestrator-settings';
import { getPluginThemes, type PluginThemeSummary } from './plugin-theme-store';
import * as projectStore from './project-store';
import { isPreviewEligible } from './preview-eligible';
import { maskSyntheticQuotaView } from './provider-quota';
import * as sessionSettings from './session-settings';
import { peekStoredSettingsSync, type PeekedSettings, type SettingsCommitPrecondition } from './settings-store';
import * as soundService from './sound-service';
import * as themeService from './theme-service';
import { readUsageSummary } from './usage-summary';

export interface AppParityReply {
  status: number;
  body: unknown;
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
  getBuiltinThemes: () => ReadonlyArray<{ id: string; name: string; type: 'dark' | 'light' }>;
  getPluginThemes: () => PluginThemeSummary[];
  getOrchestratorSettings: () => orchestratorSettings.OrchestratorSettings;
  getHeadlessSettings: () => headlessSettings.HeadlessSettings;
  getOrchestrationSettings: () => orchestrationSettings.OrchestrationSettings;
  getSessionSettings: () => sessionSettings.SessionSettings;
  getExperimentalSettingsForRenderer: () => ExperimentalSettings;
  isExperimentalSettingsUnreadable: () => boolean;
  isPreviewEligible: () => boolean;
  listProjects: () => Promise<Project[]>;
  readUsageSummary: (days: UsageSummaryDays, options?: UsageSummaryOptions) => Promise<UsageSummary>;
  maskSyntheticQuotaView: typeof maskSyntheticQuotaView;
  getAllSoundPacks: () => Promise<SoundPackInfo[]>;
  getUpdateStatus: () => UpdateStatus;
  getUpdateSettings: () => UpdateSettings;
  getAppVersion: () => string;
  getSelfUpdateUnsupportedReason: () => string | null;
  recordSettingsChanged: (section: Parameters<typeof settingsChanged>[0]) => void;
}

const DEFAULT_DEPS: AnnexAppParityDeps = {
  peekSettings: (filename) => peekStoredSettingsSync(filename, { maxBytes: 64 * 1024 }),
  getLoggingSettings: () => logSettings.getSettings(),
  updateLoggingSettings: (fn, precondition) => logSettings.updateSettings(fn, precondition),
  syncLocalRecording: () => syncLocalRecording(),
  getLogNamespaces: () => listLogNamespaces(getDiagNamespaces()),
  getThemeSettings: () => themeService.getSettings(),
  getBuiltinThemes: () => Object.values(BUILTIN_THEMES).map((t) => ({ id: t.id, name: t.name, type: t.type })),
  getPluginThemes: () => getPluginThemes(),
  getOrchestratorSettings: () => orchestratorSettings.getSettings(),
  getHeadlessSettings: () => headlessSettings.getSettings(),
  getOrchestrationSettings: () => orchestrationSettings.getSettings(),
  getSessionSettings: () => sessionSettings.getSettings(),
  getExperimentalSettingsForRenderer: () => experimentalSettings.getSettingsForRenderer(),
  isExperimentalSettingsUnreadable: () => experimentalSettings.savedSettingsUnreadable(),
  isPreviewEligible: () => isPreviewEligible(),
  listProjects: () => projectStore.list(),
  readUsageSummary: (days, options) => readUsageSummary(days, options),
  maskSyntheticQuotaView,
  getAllSoundPacks: () => soundService.getAllSoundPacks(),
  getUpdateStatus: () => autoUpdateService.getStatus(),
  getUpdateSettings: () => autoUpdateService.getSettings(),
  getAppVersion: () => app.getVersion(),
  getSelfUpdateUnsupportedReason: () => autoUpdateService.getSelfUpdateUnsupportedReason(),
  recordSettingsChanged: (section) => settingsChanged(section),
};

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

const refuse = (status: number, error: string, message?: string): AppParityReply => ({
  status,
  body: message !== undefined ? { error, message: redactSecretValues(message) } : { error },
});

const revoked = (): AppParityReply => refuse(403, 'authorization_revoked');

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

export function createAnnexAppParityHost(deps: AnnexAppParityDeps = DEFAULT_DEPS) {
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
    const namespaces = deps.getLogNamespaces();
    if (!authorized()) return revoked();
    const body: RemoteLoggingNamespacesResponse = { namespaces };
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

    deps.recordSettingsChanged('logging');
    try {
      await deps.syncLocalRecording();
    } catch {
      // telemetry-exempt: settings already committed to disk; report committed state rather than 500.
      return { status: 409, body: { error: 'settings_committed_sync_failed', committed: true } };
    }

    if (!authorized()) {
      return { status: 409, body: { error: 'settings_committed_connection_changed', committed: true } };
    }
    const nextRaw = deps.peekSettings('logging-settings.json');
    const nextRevision = settingsFileRevision(nextRaw);
    if (nextRevision === null) return refuse(409, 'settings_unreadable');
    const body: RemoteLoggingSettingsResponse = {
      settings: deps.getLoggingSettings(),
      revision: nextRevision,
    };
    return { status: 200, body };
  }

  async function readTheme(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const raw = deps.peekSettings('theme-settings.json');
    const revision = settingsFileRevision(raw);
    if (revision === null) return refuse(409, 'settings_unreadable');
    const settings = deps.getThemeSettings();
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
    if (!authorized()) return revoked();
    const body: RemoteThemeResponse = {
      settings: { themeId: settings.themeId },
      availableThemes,
      revision,
    };
    return { status: 200, body };
  }

  async function readOrchestratorSettings(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const raw = deps.peekSettings('orchestrator-settings.json');
    const revision = settingsFileRevision(raw);
    if (revision === null) return refuse(409, 'settings_unreadable');
    const settings = deps.getOrchestratorSettings();
    if (!authorized()) return revoked();
    const body: RemoteOrchestratorSettingsResponse = {
      settings: {
        enabled: [...(settings.enabled ?? [])],
        ...(settings.hookServerEnabled !== undefined && { hookServerEnabled: { ...settings.hookServerEnabled } }),
        ...(settings.autoDetected !== undefined && { autoDetected: settings.autoDetected }),
      },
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

    const raw = await deps.readUsageSummary(
      daysNum as UsageSummaryDays,
      refreshQuota === true ? { refreshQuota: true } : undefined,
    );
    if (!authorized()) return revoked();
    const providers = raw.providers.map((provider) => ({
      ...provider,
      ...(provider.quota !== undefined && {
        quota: deps.maskSyntheticQuotaView(provider.id, provider.quota),
      }),
    }));
    const body: UsageSummary = { ...raw, providers };
    return { status: 200, body };
  }

  async function readSoundPacks(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const packs = await deps.getAllSoundPacks();
    if (!authorized()) return revoked();
    const body: RemoteSoundPacksResponse = { packs: packs.map(sanitizeSoundPack) };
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

  return {
    readLoggingSettings,
    readLoggingNamespaces,
    saveLoggingSettings,
    readTheme,
    readOrchestratorSettings,
    readHeadlessSettings,
    readOrchestrationSettings,
    readSessionSettings,
    readExperimentalSettings,
    readUsageSummary: readUsageSummaryRoute,
    readSoundPacks,
    readUpdateStatus,
  };
}

export const annexAppParity = createAnnexAppParityHost();
