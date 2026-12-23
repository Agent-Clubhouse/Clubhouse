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
import { isPlainRecord } from '../../shared/records';
import { answerWith, changing, refuse as refuseSaying, whileAuthorized, type ParityAccess } from './annex-parity-access';
import { bodyFields, emptyBody, idFrom, invalidBody, invalidId, invalidQuery, isSafeName, okUnlessCut, queryValues, roomIn } from './annex-parity-input';
import type { ParityReply } from './annex-parity-routes';

export type AppParityReply = ParityReply;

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
  return [secret, secret.trim()].filter(Boolean).reduce((out, form) => out.split(form).join('<redacted>'), input);
}

const ok = (body: unknown): ParityReply => ({ status: 200, body });

const refuse = (status: number, error: string, message?: string): ParityReply => (
  refuseSaying(status, error, message === undefined ? undefined : sanitizePublicErrorText(message))
);

/** The answer for a change that is made when something after it didn't go as it should. */
const madeBut = (error: string): ParityReply => ({ status: 409, body: { error, committed: true }, committed: true });

const countOf = (value: number): number => (Number.isFinite(value) && value >= 0 ? value : 0);
const textUpTo = (value: unknown, maxLength: number): string | null => (typeof value === 'string' ? value.slice(0, maxLength) : null);

function sanitizeFeedbackStatus({ storage, outbox, ...raw }: FeedbackStatus): FeedbackStatus {
  const correlationWaiting = countOf(outbox.correlationWaiting ?? 0);
  return {
    started: raw.started === true,
    state: raw.state,
    connected: raw.connected === true,
    enrolled: raw.enrolled === true,
    canCapture: raw.canCapture === true,
    notice: raw.notice ?? null,
    expiresAt: textUpTo(raw.expiresAt, 64),
    storage: storage.available === true
      ? { available: true }
      : { available: false, reason: sanitizePublicErrorText(String(storage.reason ?? 'storage-unavailable'), MAX_FEEDBACK_STORAGE_REASON_LENGTH) },
    outbox: {
      state: textUpTo(outbox.state, 64) ?? 'checking',
      pending: countOf(outbox.pending),
      blocked: countOf(outbox.blocked),
      ...(correlationWaiting > 0 && { correlationWaiting }),
      heldForEnrollment: countOf(outbox.heldForEnrollment),
      heldBytes: countOf(outbox.heldBytes),
      heldUnreadable: countOf(outbox.heldUnreadable),
      heldUnreadableBytes: countOf(outbox.heldUnreadableBytes),
      releaseToken: textUpTo(outbox.releaseToken, MAX_FEEDBACK_HELD_TOKEN_LENGTH),
      clearToken: textUpTo(outbox.clearToken, MAX_FEEDBACK_HELD_TOKEN_LENGTH),
      bytes: countOf(outbox.bytes),
      maxItems: countOf(outbox.maxItems),
      maxBytes: countOf(outbox.maxBytes),
    },
    // Never forward host report ids over Annex.
    received: [],
  };
}

const isFlag = (value: unknown): value is boolean => typeof value === 'boolean';
const isSpawnMode = (value: unknown): value is SpawnMode => value === 'headless' || value === 'interactive';
const isHelperCap = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_HELPER_LIMIT;
const isNamespacesPatch = (value: unknown): value is Record<string, boolean> => {
  const entries = isPlainRecord(value) ? Object.entries(value) : null;
  return entries !== null && entries.length <= MAX_LOG_NAMESPACES_PATCH && entries.every(([name, on]) => isSafeName(name) && isValidLogNamespace(name) && isFlag(on));
};

/** Those of these fields that are given, each of which has to be right. */
function givenFields<Fields extends object>(body: Record<string, unknown>, rules: { [Name in keyof Fields]: (value: unknown) => value is Fields[Name] }): Partial<Fields> {
  const names = (Object.keys(rules) as Array<keyof Fields & string>).filter((name) => name in body);
  return names.every((name) => rules[name](body[name])) ? Object.fromEntries(names.map((name) => [name, body[name]])) as Partial<Fields> : invalidBody();
}

type Overrides<Value> = Record<string, Value | null>;

/** What to change for each project, by its id. Null goes back to the default. */
function overridesFrom<Value>(raw: unknown, isValue: (value: unknown) => value is Value): Overrides<Value> {
  const entries = isPlainRecord(raw) ? Object.entries(raw) : invalidBody();
  if (entries.length > MAX_PROJECT_OVERRIDES_PATCH) return invalidBody();
  for (const [projectId, value] of entries) {
    if (!isSafeName(projectId) || !isValidParityId(projectId)) return invalidId();
    if (value !== null && !isValue(value)) return invalidBody();
  }
  return raw as Overrides<Value>;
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

/** The saved overrides with these changed, whatever way the same folder was written before. */
function withOverrides<Value>(saved: Record<string, Value> | undefined, changes: ReadonlyMap<string, Value | null>): Record<string, Value> {
  const changed = new Set([...changes.keys()].map(normalizeProjectKey));
  return Object.fromEntries([
    ...Object.entries(saved ?? {}).filter(([projectPath]) => !changed.has(normalizeProjectKey(projectPath))),
    ...[...changes].filter((change): change is [string, Value] => change[1] !== null),
  ]);
}

const safeHttpUrl = (url: string | null | undefined): string | null => (
  typeof url === 'string' && URL.canParse(url) && ['https:', 'http:'].includes(new URL(url).protocol) ? url : null
);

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

/** A settings file a paired computer can read. */
interface SettingsFile { name: string; view: () => object | Promise<object> }

export function createAnnexAppParityHost(deps: AnnexAppParityDeps = getDefaultDeps()) {
  type Step = ParityAccess['step'];

  const read = (run: (step: Step) => Promise<ParityReply>) => (authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, ({ step }) => run(step));

  /** The settings overrides that belong to a project here, by its id: a caller never sees the folders. */
  async function overridesById<Value>(overrides: Record<string, Value> | undefined, isValue: (value: unknown) => value is Value): Promise<Record<string, Value>> {
    const idByPath = new Map((await deps.listProjects()).map((p) => [normalizeProjectKey(p.path), p.id] as const));
    return Object.fromEntries(Object.entries(overrides ?? {}).flatMap(([projectPath, value]) => {
      const id = idByPath.get(normalizeProjectKey(projectPath));
      return id && isValue(value) ? [[id, value]] : [];
    }));
  }

  function availableThemes(): RemoteThemeSummary[] {
    const themes = new Map<string, RemoteThemeSummary>();
    for (const { id, name, type } of deps.getBuiltinThemes()) if (!themes.has(id)) themes.set(id, { id, name, type, source: 'builtin' });
    for (const { id, name, type } of deps.getPluginThemes()) if (!themes.has(id)) themes.set(id, { id, name: redactSecretValues(name), type, source: 'plugin' });
    return [...themes.values()];
  }

  const LOGGING: SettingsFile = {
    name: 'logging-settings.json',
    view: (): Omit<RemoteLoggingSettingsResponse, 'revision'> => ({ settings: deps.getLoggingSettings() }),
  };
  const THEME: SettingsFile = {
    name: 'theme-settings.json',
    view: (): Omit<RemoteThemeResponse, 'revision'> => {
      const { themeId } = deps.getThemeSettings();
      const { take, wasCut } = roomIn([], MAX_AVAILABLE_THEMES_RESPONSE_BYTES);
      const themes = take(availableThemes(), MAX_AVAILABLE_THEMES_RESPONSE);
      return { settings: { themeId }, availableThemes: themes, ...(wasCut() && { truncated: true as const }) };
    },
  };
  const ORCHESTRATORS: SettingsFile = {
    name: 'orchestrator-settings.json',
    view: (): Omit<RemoteOrchestratorSettingsResponse, 'revision'> => {
      const { enabled, hookServerEnabled, autoDetected } = deps.getOrchestratorSettings();
      return {
        settings: {
          enabled: [...(enabled ?? [])],
          ...(hookServerEnabled !== undefined && { hookServerEnabled: { ...hookServerEnabled } }),
          ...(autoDetected !== undefined && { autoDetected }),
        },
        registeredProviders: deps.getRegisteredProviders().map(({ id, displayName }) => ({ id, displayName })),
      };
    },
  };
  const HEADLESS: SettingsFile = {
    name: 'headless-settings.json',
    view: async (): Promise<Omit<RemoteHeadlessSettingsResponse, 'revision'>> => {
      const { enabled, defaultMode, projectOverrides } = deps.getHeadlessSettings();
      return {
        defaultMode: defaultMode ?? (enabled !== false ? 'headless' : 'interactive'),
        ...(enabled !== undefined && { enabled }),
        projectOverridesById: await overridesById(projectOverrides, isSpawnMode),
      };
    },
  };
  const DEFAULT_ACCESS: SettingsFile = {
    name: 'free-agent-settings.json',
    view: (): Omit<RemoteDefaultAccessResponse, 'revision'> => ({ level: deps.getDefaultAccess() }),
  };
  const ORCHESTRATION: SettingsFile = {
    name: 'orchestration-settings.json',
    view: (): Omit<RemoteOrchestrationSettingsResponse, 'revision'> => {
      const saved = deps.getOrchestrationSettings();
      return {
        settings: {
          globalHelperCap: saved.globalHelperCap,
          ...(saved.controllerHelperCap !== undefined && { controllerHelperCap: saved.controllerHelperCap }),
          ...(saved.helperPresets !== undefined && { helperPresets: saved.helperPresets }),
          ...(saved.helperPresetsRevision !== undefined && { helperPresetsRevision: saved.helperPresetsRevision }),
          ...(saved.autoHelpers !== undefined && { autoHelpers: saved.autoHelpers }),
          ...(saved.copilotAuto !== undefined && { copilotAuto: saved.copilotAuto }),
          ...(saved.helperAutoBudget !== undefined && { helperAutoBudget: saved.helperAutoBudget }),
          ...(saved.helperAutoRules !== undefined && { helperAutoRules: saved.helperAutoRules }),
        },
      };
    },
  };
  const SESSION: SettingsFile = {
    name: 'session-settings.json',
    view: async (): Promise<Omit<RemoteSessionSettingsResponse, 'revision'>> => {
      const { promptForName, projectOverrides } = deps.getSessionSettings();
      return { promptForName: promptForName === true, projectOverridesById: await overridesById(projectOverrides, isFlag) };
    },
  };

  const revisionOf = (file: SettingsFile): string | null => settingsFileRevision(deps.peekSettings(file.name));

  const readSettings = (file: SettingsFile) => read(async (step) => {
    const revision = revisionOf(file);
    return revision === null ? refuse(409, 'settings_unreadable') : ok({ ...(await step(() => file.view())), revision });
  });

  interface SettingsChange<Input> {
    /** The fields a caller sends, next to the revision they read. */
    fields: readonly string[];
    parse: (body: Record<string, unknown>, step: Step) => Input | Promise<Input>;
    save: (input: Input, precondition: SettingsCommitPrecondition) => Promise<unknown>;
    refusal?: (error: unknown) => ParityReply | undefined;
    /** Puts the change into effect and tells everyone else. */
    apply: (input: Input) => void | Promise<void>;
    applyFailed?: string;
  }

  /**
   * Saves a settings file unless someone changed it since the caller read it, and answers with what is
   * in it then. From when it's saved, whatever goes wrong is answered as such and not as a refusal.
   */
  const saveSettings = <Input>(file: SettingsFile, { fields, parse, save, refusal, apply, applyFailed = 'settings_committed_side_effect_failed' }: SettingsChange<Input>) =>
    (raw: unknown, authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async (access) => {
      const { expectedRevision, ...body } = bodyFields(raw, ['expectedRevision', ...fields]);
      if (!isValidAppParityRevision(expectedRevision)) return invalidBody();
      const input = await parse(body, access.step);
      let saved = false;
      return changing(access, {
        made: () => saved, ended: madeBut('settings_committed_connection_changed'), failed: madeBut('settings_committed_readback_unavailable'), refusal,
      }, async (check) => {
        const unchanged = (): void => {
          check();
          const revision = revisionOf(file);
          if (revision === null) answerWith(refuse(409, 'settings_unreadable'));
          if (revision !== expectedRevision) answerWith(refuse(409, 'settings_changed'));
        };
        unchanged();
        await save(input, { prepare: async () => {}, check: unchanged });
        saved = true;
        try {
          await apply(input);
        } catch {
          // telemetry-exempt: the settings are saved already, which matters more to the caller than why this failed.
          return madeBut(applyFailed);
        }
        check();
        const revision = revisionOf(file);
        return revision === null ? madeBut('settings_committed_readback_unavailable') : ok({ ...(await file.view()), revision });
      });
    });

  /** The folders of the projects to change, which all have to be here. */
  async function byFolder<Value>(overrides: Overrides<Value>, step: Step): Promise<Map<string, Value | null>> {
    const entries = Object.entries(overrides);
    const projects = entries.length > 0 ? await step(() => deps.listProjects()) : [];
    const pathById = new Map(projects.map((p) => [p.id, p.path] as const));
    return new Map(entries.map(([projectId, value]) => [pathById.get(projectId) || answerWith(refuse(404, 'project_not_found')), value]));
  }

  const readLoggingNamespaces = read(async (step) => {
    const { take, wasCut } = roomIn([], MAX_LOG_NAMESPACES_RESPONSE_BYTES);
    const body: RemoteLoggingNamespacesResponse = { namespaces: take(await step(() => deps.getLogNamespaces()), MAX_LOG_NAMESPACES_RESPONSE) };
    return okUnlessCut(body, wasCut());
  });

  type LoggingPatch = Pick<LoggingSettings, 'enabled' | 'retention' | 'minLogLevel' | 'namespaces'> & { diagBudgetNoteDismissed: boolean };

  /** Only namespaces that are in use here, or were saved before. */
  function knownNamespaces({ namespaces }: Partial<LoggingPatch>, saved: Record<string, boolean> | undefined): void {
    if (!namespaces) return;
    const known = new Set([...deps.getLogNamespaces(), ...Object.keys(saved ?? {})]);
    if (!Object.keys(namespaces).every((name) => known.has(name))) answerWith(refuse(400, 'unknown_log_namespace'));
  }

  const saveLoggingSettings = saveSettings(LOGGING, {
    fields: ['enabled', 'namespaces', 'retention', 'minLogLevel', 'diagBudgetNoteDismissed'],
    parse: (body) => {
      const patch = givenFields<LoggingPatch>(body, {
        enabled: isFlag, retention: isValidLogRetention, minLogLevel: isValidLogLevel, diagBudgetNoteDismissed: isFlag, namespaces: isNamespacesPatch,
      });
      if (Object.keys(patch).length === 0) return invalidBody();
      knownNamespaces(patch, deps.getLoggingSettings().namespaces);
      return patch;
    },
    save: (patch, precondition) => deps.updateLoggingSettings((current) => {
      knownNamespaces(patch, current.namespaces);
      return { ...current, ...patch, ...(patch.namespaces && { namespaces: { ...current.namespaces, ...patch.namespaces } }) };
    }, precondition),
    apply: async () => {
      deps.recordSettingsChanged('logging');
      await deps.syncLocalRecording();
    },
    applyFailed: 'settings_committed_sync_failed',
  });

  const saveTheme = saveSettings(THEME, {
    fields: ['themeId'],
    parse: ({ themeId }): ThemeId => {
      if (!isValidThemeIdInput(themeId)) return invalidBody();
      return availableThemes().some((t) => t.id === themeId) ? themeId : answerWith(refuse(400, 'invalid_theme', 'Theme is not installed on this computer.'));
    },
    save: (themeId, precondition) => deps.updateThemeSettings((current) => ({ ...current, themeId }), precondition),
    apply: (themeId) => {
      deps.recordThemeChanged(themeId);
      deps.broadcastThemeChangedToWindows();
      deps.broadcastThemeChangedToAnnex();
    },
  });

  const isRegistered = (id: string): boolean => deps.getRegisteredProviders().some((p) => p.id === id);

  const saveOrchestratorSettings = saveSettings(ORCHESTRATORS, {
    fields: ['enabled'],
    parse: ({ enabled }): string[] => {
      if (!Array.isArray(enabled) || enabled.length > MAX_ORCHESTRATOR_ENTRIES) return invalidBody();
      const saved = deps.getOrchestratorSettings().enabled ?? [];
      for (const id of enabled) {
        if (!isValidOrchestratorId(id)) return invalidBody();
        if (!isRegistered(id) && !saved.includes(id)) return answerWith(refuse(400, 'unknown_orchestrator'));
      }
      return [...new Set<string>(enabled)];
    },
    save: (enabled, precondition) => deps.updateOrchestratorSettingsChecked({ enabled }, deps.isOrchestratorAvailable, precondition),
    refusal: (error) => (error instanceof orchestratorSettings.LastAvailableCliError
      ? refuse(409, 'last_available_cli', 'At least one installed CLI must stay turned on.') : undefined),
    apply: () => {
      deps.recordSettingsChanged('orchestrators');
      deps.broadcastSnapshotRefresh();
    },
  });

  const setOrchestratorHookServer = saveSettings(ORCHESTRATORS, {
    fields: ['orchestratorId', 'enabled'],
    parse: ({ orchestratorId, enabled }) => {
      if (!isValidOrchestratorId(orchestratorId) || !isFlag(enabled)) return invalidBody();
      return isRegistered(orchestratorId) ? { orchestratorId, enabled } : answerWith(refuse(400, 'unknown_orchestrator'));
    },
    save: ({ orchestratorId, enabled }, precondition) => deps.setOrchestratorHookServerEnabled(orchestratorId, enabled, precondition),
    apply: ({ orchestratorId, enabled }) => deps.onOrchestratorHookServerChanged(orchestratorId, enabled),
  });

  const saveHeadlessSettings = saveSettings(HEADLESS, {
    fields: ['defaultMode', 'projectOverridesById'],
    parse: async (body, step) => {
      const mode = givenFields<{ defaultMode: SpawnMode }>(body, { defaultMode: isSpawnMode });
      if (!('projectOverridesById' in body)) return mode.defaultMode ? { mode, overrides: new Map<string, SpawnMode | null>() } : invalidBody();
      return { mode, overrides: await byFolder(overridesFrom(body.projectOverridesById, isSpawnMode), step) };
    },
    save: ({ mode, overrides }, precondition) => deps.updateHeadlessSettings((current) => (
      { ...current, ...mode, ...(overrides.size > 0 && { projectOverrides: withOverrides(current.projectOverrides, overrides) }) }
    ), precondition),
    apply: () => deps.recordSettingsChanged('headless'),
  });

  const setDefaultAccess = saveSettings(DEFAULT_ACCESS, {
    fields: ['level'],
    parse: ({ level }): AccessLevel => (isAccessLevel(level) ? level : invalidBody()),
    save: (level, precondition) => deps.setDefaultAccess(level, precondition),
    apply: () => {
      deps.recordSettingsChanged('free_agent');
      deps.broadcastSnapshotRefresh();
    },
  });

  const saveOrchestrationSettings = saveSettings(ORCHESTRATION, {
    fields: ['globalHelperCap', 'controllerHelperCap'],
    parse: ({ globalHelperCap, ...body }) => (
      isHelperCap(globalHelperCap) ? { globalHelperCap, ...givenFields<{ controllerHelperCap: number }>(body, { controllerHelperCap: isHelperCap }) } : invalidBody()
    ),
    save: (caps, precondition) => deps.saveOrchestrationSettings(caps, { precondition }),
    apply: () => {
      deps.recordSettingsChanged('orchestration');
      deps.broadcastOrchestrationSettingsChanged(deps.getOrchestrationSettings());
      deps.broadcastSnapshotRefresh();
    },
  });

  const saveSessionSettings = saveSettings(SESSION, {
    fields: ['promptForName', 'projectOverridesById'],
    parse: async (body, step) => {
      const prompt = givenFields<{ promptForName: boolean }>(body, { promptForName: isFlag });
      if (!('projectOverridesById' in body)) return 'promptForName' in prompt ? { prompt, overrides: new Map<string, boolean | null>() } : invalidBody();
      return { prompt, overrides: await byFolder(overridesFrom(body.projectOverridesById, isFlag), step) };
    },
    save: ({ prompt, overrides }, precondition) => deps.updateSessionSettings((current) => (
      { ...current, ...prompt, ...(overrides.size > 0 && { projectOverrides: withOverrides(current.projectOverrides, overrides) }) }
    ), precondition),
    apply: () => deps.recordSettingsChanged('session'),
  });

  const readExperimentalSettings = read((step) => step(() => {
    const raw = deps.peekSettings('experimental-settings.json');
    const unreadable = deps.isExperimentalSettingsUnreadable();
    const previewEligible = deps.isPreviewEligible();
    const known = Object.entries(deps.getExperimentalSettingsForRenderer()).filter(([name, on]) => KNOWN_EXPERIMENTAL_KEYS.has(name) && isFlag(on));
    const body: RemoteExperimentalSettingsResponse = {
      settings: Object.fromEntries(known) as Record<string, boolean>,
      unreadable,
      previewEligible,
      revision: hashValue([raw, unreadable, previewEligible]),
    };
    return ok(body);
  }));

  const readUsageSummaryRoute = (query: URLSearchParams, authorized: () => boolean): Promise<ParityReply> => read(async (step) => {
    const asked = queryValues(query, ['days', 'refreshQuota']);
    const days = USAGE_SUMMARY_DAYS.find((count) => String(count) === asked.days) ?? invalidQuery();
    if (asked.refreshQuota !== undefined && !['true', 'false'].includes(asked.refreshQuota)) return invalidQuery();
    const raw = await step(() => (asked.refreshQuota === 'true' ? deps.readUsageSummary(days, { refreshQuota: true }) : deps.readUsageSummary(days)));
    const providers = raw.providers.map(({ projections: _unmasked, ...provider }) => {
      if (provider.quota === undefined) return provider;
      const quota = deps.maskSyntheticQuotaView(provider.id, provider.quota);
      // Again from the masked view: the host's were made from the reading as it is.
      const projections = deps.providerQuotaProjections(provider.id, quota);
      return { ...provider, quota, ...(Object.keys(projections).length > 0 && { projections }) };
    });
    const body: UsageSummary = { ...raw, providers };
    return ok(body);
  })(authorized);

  const readSoundPacks = read(async (step) => {
    const all = await step(() => deps.getAllSoundPacks());
    const { take, wasCut } = roomIn([], MAX_SOUND_PACKS_RESPONSE_BYTES);
    const body: RemoteSoundPacksResponse = { packs: take(all.map(sanitizeSoundPack), MAX_SOUND_PACKS_RESPONSE) };
    return okUnlessCut(body, wasCut());
  });

  const readUpdateStatus = read((step) => step(() => {
    const status = deps.getUpdateStatus();
    const { lastCheck } = deps.getUpdateSettings();
    const body: RemoteUpdateStatusResponse = {
      state: status.state,
      currentVersion: deps.getAppVersion(),
      availableVersion: status.availableVersion ?? null,
      releaseNotes: status.releaseNotes !== null ? redactSecretValues(status.releaseNotes) : null,
      releaseMessage: status.releaseMessage !== null ? redactSecretValues(status.releaseMessage) : null,
      downloadProgress: Math.max(0, Math.min(100, Number.isFinite(status.downloadProgress) ? status.downloadProgress : 0)),
      ...(status.errorCategory !== undefined && { errorCategory: status.errorCategory }),
      error: status.error ? APP_UPDATE_FAILURE_MESSAGES[status.errorCategory ?? 'check'] : null,
      artifactUrl: safeHttpUrl(status.artifactUrl),
      applyAttempted: status.applyAttempted === true,
      lastCheck: typeof lastCheck === 'string' ? lastCheck : null,
      unsupportedReason: deps.getSelfUpdateUnsupportedReason(),
    };
    return ok(body);
  }));

  const readFeedbackStatus = read(async (step) => (
    ok(sanitizeFeedbackStatus(await step(() => (deps.isFeedbackEnabled() ? deps.getFeedbackStatus() : deps.getStoppedFeedbackStatus()))))
  ));

  /**
   * A route that changes the feedback connection or what waits for it. `done` says from the result
   * whether anything changed, and `checked` whether the service had come as far as changing it.
   */
  function changeFeedback<Input, Result extends { status: FeedbackStatus }>({ parse, run, done, answer, failed, scrub = (message) => message }: {
    parse: (body: unknown) => Input;
    run: (input: Input, check: () => void) => Promise<Result>;
    done: (result: Result, input: Input, checked: boolean) => boolean;
    answer: (result: Result) => Omit<Result, 'status'>;
    failed: string;
    scrub?: (message: string, input: Input) => string;
  }) {
    return (body: unknown, authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async (access) => {
      const input = parse(body);
      if (!deps.isFeedbackEnabled()) return refuse(409, 'feedback_stopped', 'Clubhouse is quitting.');
      let made = false;
      return changing(access, {
        made: () => made,
        ended: madeBut('feedback_committed_connection_changed'),
        refusal: (error) => refuse(409, failed, (error instanceof Error && scrub(error.message, input)) || undefined),
      }, async (check) => {
        let checked = false;
        try {
          const result = await run(input, () => { check(); checked = true; });
          made = done(result, input, checked);
          return ok({ ...answer(result), status: sanitizeFeedbackStatus(result.status) });
        } catch (error) {
          made ||= (error as { committed?: unknown } | null)?.committed === true;
          throw error;
        }
      });
    });
  }

  const UNSURE_NOTICES: ReadonlyArray<FeedbackStatus['notice']> = ['access-required', 'connection-uncertain', 'enrollment-response-rejected'];

  const connectFeedback = changeFeedback({
    parse: (body) => {
      const { invitation } = bodyFields(body, ['invitation']);
      return isValidFeedbackInvitation(invitation) ? invitation : invalidBody();
    },
    run: (invitation, check) => deps.connectFeedback(invitation, check),
    // The invitation may be used up without a connection to show for it.
    done: ({ connected, status }, invitation, checked) => (
      connected === true || (checked && /^[A-Za-z0-9_-]{43}$/.test(invitation.trim()) && UNSURE_NOTICES.includes(status.notice))
    ),
    answer: ({ connected }) => ({ connected: connected === true }),
    failed: 'feedback_connect_failed',
    scrub: scrubSubmittedSecret,
  });

  const disconnectFeedback = changeFeedback({
    parse: (body) => bodyFields(body, []),
    run: (_body, check) => deps.disconnectFeedback(check),
    done: ({ forgotten }) => forgotten === true,
    answer: ({ forgotten, revoked }) => ({ forgotten: forgotten === true, revoked: isFlag(revoked) ? revoked : null }),
    failed: 'feedback_disconnect_failed',
  });

  const heldTokenFrom = (name: string) => (body: unknown): string => {
    const token = bodyFields(body, [name])[name];
    return isValidFeedbackHeldToken(token) ? token : invalidBody();
  };

  const releaseHeldFeedback = changeFeedback({
    parse: heldTokenFrom('releaseToken'),
    run: (token, check) => deps.releaseHeldFeedback(token, check),
    done: ({ released }) => released > 0,
    answer: ({ released, remaining, failed, code }) => ({ released, remaining, failed, ...(code !== undefined && { code }) }),
    failed: 'feedback_release_held_failed',
  });

  const clearHeldFeedback = changeFeedback({
    parse: heldTokenFrom('clearToken'),
    run: (token, check) => deps.clearHeldFeedback(token, check),
    done: ({ cleared }) => cleared > 0,
    answer: ({ cleared, remaining, failed, code }) => ({ cleared, remaining, failed, ...(code !== undefined && { code }) }),
    failed: 'feedback_clear_held_failed',
  });

  const deleteSoundPack = (packIdRaw: string, body: unknown, authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async (access) => {
    const packId = idFrom(packIdRaw, isValidSoundPackId);
    if (packId.startsWith('plugin:')) return refuse(400, 'plugin_pack_not_deletable', 'Plugin sound packs cannot be deleted here.');
    emptyBody(body);
    let deleted = false;
    return changing(access, {
      made: () => deleted,
      ended: madeBut('settings_committed_connection_changed'),
      refusal: (error) => (error instanceof SoundPackNotPublishedError
        ? refuse(409, 'sound_pack_busy', 'Wait for the active sound pack import to finish before deleting.') : undefined),
    }, async (check) => {
      deleted = await deps.deleteSoundPack(packId, check);
      const answer: RemoteDeleteSoundPackResponse = { deleted: true, packId };
      return deleted ? ok(answer) : refuse(404, 'sound_pack_not_found');
    });
  });

  return {
    readLoggingSettings: readSettings(LOGGING),
    readLoggingNamespaces,
    saveLoggingSettings,
    readTheme: readSettings(THEME),
    saveTheme,
    readOrchestratorSettings: readSettings(ORCHESTRATORS),
    saveOrchestratorSettings,
    setOrchestratorHookServer,
    readHeadlessSettings: readSettings(HEADLESS),
    saveHeadlessSettings,
    readDefaultAccess: readSettings(DEFAULT_ACCESS),
    setDefaultAccess,
    readOrchestrationSettings: readSettings(ORCHESTRATION),
    saveOrchestrationSettings,
    readSessionSettings: readSettings(SESSION),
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
