import { useCallback, useEffect, useRef, useState } from 'react';
import {
  isManagedLibraryPage,
  MANAGED_LIBRARY_LIMITS,
  type ManagedLibraryKind,
  type ManagedLibraryPage,
  type ManagedLibraryQuery,
} from '../../../shared/remote-managed-library';
import { isOtherAppPreferences, type OtherAppPreferences } from '../../../shared/remote-other-app-preferences';
import type { ClipboardPreference } from '../../../shared/remote-clipboard-security-preferences';
import type { EditorTextPreference } from '../../../shared/remote-editor-preferences';
import {
  VALID_LOG_LEVELS,
  VALID_LOG_RETENTIONS,
  type RemoteDefaultAccessResponse,
  type RemoteHeadlessSettingsResponse,
  type RemoteLoggingSettingsPatch,
  type RemoteLoggingSettingsResponse,
  type RemoteOrchestratorSettingsResponse,
  type RemoteSessionSettingsResponse,
  type RemoteThemeResponse,
} from '../../../shared/remote-app-parity';
import { ACCESS_LEVELS, accessLabel, type AccessLevel } from '../../../shared/agent-access';
import type { FeedbackStatus } from '../../../shared/feedback-types';
import {
  extractAzureConnectionStringHost,
  extractOtlpEndpointHost,
  MAX_OTLP_HEADERS,
  type RemoteTelemetryEnableResult,
  type RemoteTelemetrySaveAcknowledgements,
  type RemoteTelemetryStatus,
} from '../../../shared/remote-telemetry-parity';
import type { TelemetryAcknowledgements, TelemetryConfirmation, TelemetryDestinationKind } from '../../../shared/telemetry/settings-types';
import { LOG_RETENTION_TIERS, type LogLevel, type LogRetention, type SoundPackInfo, type SpawnMode } from '../../../shared/types';
import { PLAN_PROVIDERS, UsagePlanLimits } from './UsagePlanLimits';
import { isQuotaAnswer, nextShownQuota, type ShownQuotas } from './usage-quota-cache';
import { USAGE_SUMMARY_DAYS, type UsageSummary, type UsageSummaryDays } from '../../../shared/usage-summary';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { FEEDBACK_NOTICE_TEXT, savedReportsNeedSend } from '../../stores/feedbackStore';
import { useUIStore } from '../../stores/uiStore';
import { useRemoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { Button } from '../../components/Button';
import { Toggle } from '../../components/Toggle';
import { RemoteHelperRequests } from '../annex/RemoteHelperRequests';
import { FolderSettingsPanel } from './RemoteFolderSettings';
import { SelectedAvailability } from './RemoteHostAvailabilityPanel';
import { SelectedStartup } from './RemoteStartupStatusPanel';
import { RemoteAgentAppDefaults } from './RemoteAgentAppDefaults';
import { RemoteNotificationSettings } from './RemoteNotificationSettings';
import { SoundPackImportPanel } from './RemoteSoundPackImport';
import { ManagedTemplatesField } from './RemoteManagedTemplates';
import { RemoteHelpersSettingsView } from './RemoteHelpersSettingsView';
import { Recovery } from './RemotePairingRecoveryPanel';
import { RemotePluginMarketplaceDialog } from './RemotePluginMarketplaceDialog';
import { FeedbackHeldReports } from './FeedbackHeldReports';
import { TelemetryBackfillOffer, type TelemetryBackfillApi } from './TelemetryBackfillOffer';
import { TelemetryConfirmDialog } from './TelemetryConfirmDialog';
import { connectFailedMessage } from './FeedbackSettingsView';
import {
  SettingsBlock,
  SettingsField,
  SettingsPage,
  SettingsSection,
  settingsError,
  settingsHelp,
  settingsInput,
} from './SettingsLayout';
import { RemoteAppSettingsStatus, RemoteCatalogField, useRemoteAppSettings } from './useRemoteAppSettings';
import { remoteChannelReason, remoteControlReason, remoteSurfaceReason } from './remoteCapabilityReasons';
import { roleName, usageText } from './usage-format';

interface RemotePageProps {
  satelliteId: string;
  fingerprint: string;
  hostName: string;
  connected: boolean;
  generation: number;
}

export function RemoteAboutSettingsView({ fingerprint, hostName, connected, generation }: RemotePageProps) {
  const controller = useRemoteAppSettings(fingerprint, hostName, connected, generation);
  const lifetime = useRemoteHumanLifetime(fingerprint);
  const setSettingsSubPage = useUIStore((s) => s.setSettingsSubPage);

  return (
    <SettingsPage
      title="About"
      description="Host status, availability, folders and restart controls."
      actions={<Button kind="ghost" disabled={!connected || controller.busy} onClick={controller.reload}>Refresh</Button>}
      testId="remote-about-settings"
    >
      <RemoteAppSettingsStatus hostName={hostName} connected={connected} controller={controller} />

      <div className="mt-[22px]">
        <SettingsField label="Computer">
          <span className="text-xs text-ctp-subtext1">{hostName}</span>
        </SettingsField>
        <SettingsField label="Connection">
          <span className="text-xs text-ctp-subtext1">{connected ? 'Connected' : 'Offline'}</span>
        </SettingsField>
        {controller.settings && (
          <SettingsField label="Safe mode">
            <span className="text-xs text-ctp-subtext1">{controller.settings.startup.safeMode ? 'Active' : 'Off'}</span>
          </SettingsField>
        )}
        <RemoteCatalogField settingKey="app.restart" hostName={hostName} controller={controller} connected={connected} />
        <SettingsField label="Repository imports" help={`View and manage repository imports running on ${hostName}.`}>
          <Button kind="ghost" onClick={() => setSettingsSubPage('repository-imports')}>
            Open Repository imports
          </Button>
        </SettingsField>
        <SettingsField label="Command line tool" help={remoteControlReason('app.about.cli-install', hostName)} disabled />
      </div>

      <SettingsSection title="Host availability">
        <SettingsBlock>
          {connected ? (
            <SelectedAvailability
              key={`${fingerprint}:${generation}`}
              target={{ kind: 'remote', fingerprint }}
              name={hostName}
            />
          ) : (
            <p role="status" className={settingsHelp}>Reconnect to {hostName} to read its availability.</p>
          )}
        </SettingsBlock>
      </SettingsSection>

      <SettingsSection title="Startup status">
        <SettingsBlock>
          <SelectedStartup key={`${fingerprint}:${generation}`} fingerprint={fingerprint} name={hostName} />
        </SettingsBlock>
      </SettingsSection>

      <SettingsSection title="Folders">
        <SettingsBlock>
          <FolderSettingsPanel
            key={fingerprint}
            host={fingerprint}
            label={hostName}
            generation={lifetime}
            connected={connected}
          />
        </SettingsBlock>
      </SettingsSection>
    </SettingsPage>
  );
}

export function RemoteOrchestratorSettingsView({ fingerprint, hostName, connected, generation }: RemotePageProps) {
  const controller = useRemoteAppSettings(fingerprint, hostName, connected, generation);
  const [defaultAccess, setDefaultAccess] = useState<RemoteDefaultAccessResponse | null>(null);
  const [headless, setHeadless] = useState<RemoteHeadlessSettingsResponse | null>(null);
  const [session, setSession] = useState<RemoteSessionSettingsResponse | null>(null);
  const [orchestrators, setOrchestrators] = useState<RemoteOrchestratorSettingsResponse | null>(null);
  const [loadingExtra, setLoadingExtra] = useState(false);
  const [savingExtra, setSavingExtra] = useState(false);
  const [extraError, setExtraError] = useState<string | null>(null);
  const extraAttemptRef = useRef(0);

  const loadExtra = useCallback(async () => {
    if (!connected) return;
    const attempt = ++extraAttemptRef.current;
    setLoadingExtra(true);
    setExtraError(null);
    try {
      const [accessRes, headlessRes, sessionRes, orchRes] = await Promise.all([
        window.clubhouse.annexClient.appGetDefaultAccess(fingerprint),
        window.clubhouse.annexClient.appGetHeadlessSettings(fingerprint),
        window.clubhouse.annexClient.appGetSessionSettings(fingerprint),
        window.clubhouse.annexClient.appGetOrchestratorSettings(fingerprint),
      ]);
      if (attempt !== extraAttemptRef.current) return;
      setDefaultAccess(accessRes);
      setHeadless(headlessRes);
      setSession(sessionRes);
      setOrchestrators(orchRes);
    } catch {
      if (attempt !== extraAttemptRef.current) return;
      setExtraError(`Could not read agent defaults on ${hostName}.`);
    } finally {
      if (attempt === extraAttemptRef.current) setLoadingExtra(false);
    }
  }, [fingerprint, hostName, connected]);

  useEffect(() => {
    extraAttemptRef.current++;
    setDefaultAccess(null);
    setHeadless(null);
    setSession(null);
    setOrchestrators(null);
    setExtraError(null);
    if (connected) void loadExtra();
    return () => { extraAttemptRef.current++; };
  }, [fingerprint, connected, generation, loadExtra]);

  const runSave = async (action: () => Promise<void>, fallbackMessage: string) => {
    if (!connected || savingExtra) return;
    setSavingExtra(true);
    setExtraError(null);
    try {
      await action();
    } catch (err) {
      setExtraError(err instanceof Error && err.message ? err.message : fallbackMessage);
    } finally {
      setSavingExtra(false);
    }
  };

  const toggleCli = (providerId: string, turnOn: boolean) => {
    if (!orchestrators) return;
    const current = orchestrators.settings.enabled;
    const next = turnOn
      ? (current.includes(providerId) ? current : [...current, providerId])
      : current.filter((id) => id !== providerId);
    void runSave(async () => {
      setOrchestrators(await window.clubhouse.annexClient.appSaveOrchestratorSettings(fingerprint, {
        expectedRevision: orchestrators.revision,
        enabled: next,
      }));
    }, `Could not update enabled CLIs on ${hostName}.`);
  };

  const toggleHookServer = (providerId: string, enabled: boolean) => {
    if (!orchestrators) return;
    void runSave(async () => {
      setOrchestrators(await window.clubhouse.annexClient.appSetOrchestratorHookServer(fingerprint, {
        expectedRevision: orchestrators.revision,
        orchestratorId: providerId,
        enabled,
      }));
    }, `Could not update hook server setting on ${hostName}.`);
  };

  const knownProviders = orchestrators?.registeredProviders ?? [];
  const busy = controller.busy || loadingExtra || savingExtra;

  return (
    <SettingsPage
      title="Agents & CLIs"
      description="Chat view, per-CLI defaults and app agent preferences."
      actions={(
        <Button
          kind="ghost"
          disabled={!connected || busy}
          onClick={() => {
            controller.reload();
            void loadExtra();
          }}
        >
          Refresh
        </Button>
      )}
      testId="remote-orchestrators-settings"
    >
      <RemoteAppSettingsStatus hostName={hostName} connected={connected} controller={controller} />
      {extraError && <p role="alert" className={`${settingsError} mt-3`}>{extraError}</p>}

      <SettingsSection title="Chat and view defaults">
        <RemoteCatalogField settingKey="experimental.chat" labelOverride="Chat view" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="experimental.richChatContent" labelOverride="Rich chat content" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="chatRuntime.claude-code" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="chatRuntime.codex-cli" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="chatRuntime.copilot-cli" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="chatRuntime.antigravity-cli" hostName={hostName} controller={controller} connected={connected} />
      </SettingsSection>

      <SettingsSection title="New agent defaults">
        {defaultAccess && (
          <SettingsField label="Default access" help={`Starting access level for new agents created on ${hostName}.`}>
            <select
              aria-label="Default access"
              value={defaultAccess.level}
              disabled={!connected || savingExtra}
              onChange={(e) => {
                const level = e.target.value as AccessLevel;
                void runSave(async () => {
                  setDefaultAccess(await window.clubhouse.annexClient.appSetDefaultAccess(fingerprint, {
                    expectedRevision: defaultAccess.revision,
                    level,
                  }));
                }, `Could not update default access on ${hostName}.`);
              }}
              className={`${settingsInput} cursor-pointer`}
            >
              {ACCESS_LEVELS.map((level) => (
                <option key={level} value={level}>{accessLabel(level)}</option>
              ))}
            </select>
          </SettingsField>
        )}

        {headless && (
          <SettingsField label="Quick agent mode" help={`Default spawn mode for quick agents on ${hostName}.`}>
            <select
              aria-label="Quick agent mode"
              value={headless.defaultMode}
              disabled={!connected || savingExtra}
              onChange={(e) => {
                const defaultMode = e.target.value as SpawnMode;
                void runSave(async () => {
                  setHeadless(await window.clubhouse.annexClient.appSaveHeadlessSettings(fingerprint, {
                    expectedRevision: headless.revision,
                    defaultMode,
                  }));
                }, `Could not update quick agent mode on ${hostName}.`);
              }}
              className={`${settingsInput} cursor-pointer`}
            >
              <option value="headless">Headless</option>
              <option value="interactive">Interactive</option>
            </select>
          </SettingsField>
        )}

        {session && (
          <SettingsField label="Prompt for session name" help={`Ask for a session name when a durable agent stops on ${hostName}.`}>
            <Toggle
              aria-label="Prompt for session name"
              checked={session.promptForName}
              disabled={!connected || savingExtra}
              onChange={(promptForName) => {
                void runSave(async () => {
                  setSession(await window.clubhouse.annexClient.appSaveSessionSettings(fingerprint, {
                    expectedRevision: session.revision,
                    promptForName,
                  }));
                }, `Could not update session name prompt on ${hostName}.`);
              }}
            />
          </SettingsField>
        )}
      </SettingsSection>

      {orchestrators && (
        <SettingsSection title="CLIs and hook servers">
          {knownProviders.map((provider) => {
            const isEnabled = orchestrators.settings.enabled.includes(provider.id);
            const hookOn = orchestrators.settings.hookServerEnabled?.[provider.id] ?? (provider.id === 'claude-code');
            return (
              <SettingsField key={provider.id} label={provider.displayName}>
                <div className="flex items-center gap-3">
                  <Toggle
                    aria-label={`Enable ${provider.displayName}`}
                    checked={isEnabled}
                    disabled={!connected || savingExtra}
                    onChange={(v) => toggleCli(provider.id, v)}
                  />
                  {isEnabled && (
                    <label className="flex items-center gap-1.5 text-xs text-ctp-subtext1">
                      <span>Hooks</span>
                      <Toggle
                        aria-label={`${provider.displayName} hook server`}
                        checked={hookOn}
                        disabled={!connected || savingExtra}
                        onChange={(v) => toggleHookServer(provider.id, v)}
                      />
                    </label>
                  )}
                </div>
              </SettingsField>
            );
          })}
        </SettingsSection>
      )}

      {connected ? (
        <RemoteAgentAppDefaults key={`${fingerprint}:${generation}`} host={fingerprint} name={hostName} />
      ) : (
        <SettingsSection title="Agent app defaults">
          <SettingsBlock>
            <p role="status" className={settingsHelp}>Reconnect to {hostName} to read its agent app defaults.</p>
          </SettingsBlock>
        </SettingsSection>
      )}

      <SettingsSection title="Local only settings">
        <SettingsField label="Sleep idle chat agents after" help={remoteControlReason('app.orchestrators.chat-idle-timeout', hostName)} disabled />
      </SettingsSection>
    </SettingsPage>
  );
}

export function RemoteDisplaySettingsView({ fingerprint, hostName, connected, generation }: RemotePageProps) {
  const controller = useRemoteAppSettings(fingerprint, hostName, connected, generation);
  const [themeData, setThemeData] = useState<RemoteThemeResponse | null>(null);
  const [loadingTheme, setLoadingTheme] = useState(false);
  const [savingTheme, setSavingTheme] = useState(false);
  const [themeError, setThemeError] = useState<string | null>(null);
  const themeAttemptRef = useRef(0);

  const loadTheme = useCallback(async () => {
    if (!connected) return;
    const attempt = ++themeAttemptRef.current;
    setLoadingTheme(true);
    setThemeError(null);
    try {
      const data = await window.clubhouse.annexClient.appGetTheme(fingerprint);
      if (attempt !== themeAttemptRef.current) return;
      setThemeData(data);
    } catch {
      if (attempt !== themeAttemptRef.current) return;
      setThemeError(`Could not read theme settings on ${hostName}.`);
    } finally {
      if (attempt === themeAttemptRef.current) setLoadingTheme(false);
    }
  }, [fingerprint, hostName, connected]);

  useEffect(() => {
    themeAttemptRef.current++;
    setThemeData(null);
    setThemeError(null);
    if (connected) void loadTheme();
    return () => { themeAttemptRef.current++; };
  }, [fingerprint, connected, generation, loadTheme]);

  const saveTheme = async (themeId: string) => {
    if (!themeData || !connected || savingTheme) return;
    setSavingTheme(true);
    setThemeError(null);
    try {
      const updated = await window.clubhouse.annexClient.appSaveTheme(fingerprint, {
        expectedRevision: themeData.revision,
        themeId,
      });
      setThemeData(updated);
    } catch {
      setThemeError(`Could not save theme on ${hostName}. Refresh and try again.`);
    } finally {
      setSavingTheme(false);
    }
  };

  const busy = controller.busy || loadingTheme || savingTheme;

  return (
    <SettingsPage
      title="Display & UI"
      description="Layout and theme rendering preferences."
      actions={(
        <Button
          kind="ghost"
          disabled={!connected || busy}
          onClick={() => {
            controller.reload();
            void loadTheme();
          }}
        >
          Refresh
        </Button>
      )}
      testId="remote-display-settings"
    >
      <RemoteAppSettingsStatus hostName={hostName} connected={connected} controller={controller} />

      <div className="mt-[22px]">
        {themeError && <p role="alert" className={`${settingsError} mb-3`}>{themeError}</p>}
        {themeData && (
          <SettingsField label="Theme" help={`Color theme on ${hostName}.`}>
            <select
              aria-label="Theme"
              value={themeData.settings.themeId}
              disabled={!connected || savingTheme}
              onChange={(e) => void saveTheme(e.target.value)}
              className={`${settingsInput} cursor-pointer`}
            >
              {themeData.availableThemes.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}{t.source === 'plugin' ? ' (plugin)' : ''}
                </option>
              ))}
            </select>
          </SettingsField>
        )}
        <RemoteCatalogField settingKey="experimental.newChrome" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="experimental.themeGradients" labelOverride="Theme gradients & fonts" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="app.restart" hostName={hostName} controller={controller} connected={connected} />
      </div>

      <SettingsSection title="Local only settings">
        <SettingsField label="Idle projects" help={remoteControlReason('app.display.idle-projects', hostName)} disabled />
        <SettingsField label="Project and agent order" help={remoteControlReason('app.display.sidebar-order', hostName)} disabled />
      </SettingsSection>
    </SettingsPage>
  );
}

export function RemoteAnnexSettingsView({ fingerprint, hostName, connected, generation }: RemotePageProps) {
  const controller = useRemoteAppSettings(fingerprint, hostName, connected, generation);
  const lifetime = useRemoteHumanLifetime(fingerprint);

  return (
    <SettingsPage
      title="Annex Network"
      description="Network switches, computer identity and pairing recovery."
      actions={<Button kind="ghost" disabled={!connected || controller.busy} onClick={controller.reload}>Refresh</Button>}
      testId="remote-annex-settings"
    >
      <RemoteAppSettingsStatus hostName={hostName} connected={connected} controller={controller} />

      <SettingsSection title="Network">
        <RemoteCatalogField settingKey="annex.on" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="annex.loopbackOnly" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="annex.acceptHandoffs" hostName={hostName} controller={controller} connected={connected} />
        {controller.settings?.annexRuntime && (
          <SettingsField
            label="Effective listener scope"
            help={
              controller.settings.annexRuntime.processRestricted
                ? 'The host process restricts its listening scope.'
                : controller.settings.annexRuntime.serverListening === false
                  ? 'The secure server is not listening.'
                  : undefined
            }
          >
            <span className="text-xs text-ctp-subtext1 font-mono">
              {controller.settings.annexRuntime.effectiveScope.replace(/_/g, ' ')}
            </span>
          </SettingsField>
        )}
      </SettingsSection>

      <SettingsSection title="Identity">
        <RemoteCatalogField settingKey="annex.alias" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="annex.color" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="annex.reachableAs" hostName={hostName} controller={controller} connected={connected} />
      </SettingsSection>

      <SettingsSection title="Help another device pair">
        <SettingsBlock>
          {connected ? (
            <Recovery key={`${fingerprint}:${lifetime}`} host={fingerprint} name={hostName} />
          ) : (
            <p role="status" className={settingsHelp}>Reconnect to {hostName} before requesting a pairing code.</p>
          )}
        </SettingsBlock>
      </SettingsSection>

      <SettingsSection title="Paired devices">
        <SettingsField
          label="Paired devices list"
          help={remoteSurfaceReason('app.annex', hostName)}
          disabled
        />
      </SettingsSection>

      <SettingsSection title="Reset">
        <RemoteCatalogField settingKey="annex.reset" hostName={hostName} controller={controller} connected={connected} />
      </SettingsSection>
    </SettingsPage>
  );
}

export function RemoteHelpersPage({ satelliteId, fingerprint, hostName }: RemotePageProps) {
  return (
    <div className="h-full overflow-y-auto bg-ctp-base" data-testid="remote-helpers-page">
      <RemoteHelpersSettingsView key={fingerprint} host={fingerprint} label={hostName} onDirty={() => {}} />
      <div className="px-10 pb-20 max-w-[720px] -mt-12">
        <RemoteHelperRequests satelliteId={satelliteId} />
        <SettingsSection title="Deleted helpers without an orchestrator">
          <SettingsField
            label="Deleted helpers"
            help={remoteControlReason('app.helpers.orphaned-helpers', hostName)}
            disabled
          />
        </SettingsSection>
      </div>
    </div>
  );
}

export function RemoteTemplatesSettingsView({ fingerprint, hostName, connected, generation }: RemotePageProps) {
  const lifetime = useRemoteHumanLifetime(fingerprint);
  return (
    <SettingsPage
      title="Templates"
      description={`Create, edit, copy and push managed agent templates on ${hostName}.`}
      testId="remote-templates-settings"
    >
      <SettingsBlock className="mt-[22px]">
        {connected ? (
          <ManagedTemplatesField key={`${fingerprint}:${generation}:${lifetime}`} host={fingerprint} name={hostName} />
        ) : (
          <p role="status" className={settingsHelp}>Reconnect to {hostName} to manage its templates.</p>
        )}
      </SettingsBlock>
      <SettingsSection title="Deleting templates">
        <SettingsField
          label="Delete template"
          help={remoteChannelReason('managed:delete-template', hostName)}
          disabled
        />
      </SettingsSection>
    </SettingsPage>
  );
}

const PART_TITLES: Record<Exclude<ManagedLibraryKind, 'template'>, { title: string; description: string }> = {
  block: { title: 'Instruction blocks', description: 'Recorded instruction block metadata from this computer.' },
  skill: { title: 'Skills', description: 'Recorded skill metadata from this computer.' },
  mcp: { title: 'MCP servers', description: 'Recorded MCP server metadata from this computer.' },
};

export function RemoteManagedPartLibraryView({
  kind,
  fingerprint,
  hostName,
  connected,
}: RemotePageProps & { kind: Exclude<ManagedLibraryKind, 'template'> }) {
  const [query, setQuery] = useState<ManagedLibraryQuery>({ kind });
  const [attempt, reload] = useState(0);
  const [snapshot, setSnapshot] = useState<ManagedLibraryPage | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setQuery({ kind });
  }, [kind, fingerprint]);

  useEffect(() => {
    let current = true;
    setSnapshot(null);
    setFailed(false);
    if (!connected) return () => { current = false; };
    void window.clubhouse.annexClient.getManagedLibrary(fingerprint, query).then(
      (value) => {
        if (!current) return;
        if (isManagedLibraryPage(value)
          && (value.state === 'unavailable'
            || (value.kind === query.kind && value.offset === (query.offset ?? 0)
              && (query.selection === undefined || value.selection === query.selection)))) {
          setSnapshot(value);
        } else {
          setFailed(true);
        }
      },
      () => { if (current) setFailed(true); },
    );
    return () => { current = false; };
  }, [fingerprint, query, attempt, connected]);

  const page = snapshot?.state === 'recorded'
    && (snapshot.kind !== query.kind || snapshot.offset !== (query.offset ?? 0)
      || (query.selection !== undefined && snapshot.selection !== query.selection))
    ? null
    : snapshot;
  const meta = PART_TITLES[kind];

  return (
    <SettingsPage
      title={meta.title}
      description={meta.description}
      actions={<Button kind="ghost" disabled={!connected} onClick={() => { setQuery({ kind }); reload((n) => n + 1); }}>Refresh</Button>}
      testId={`remote-managed-${kind}-settings`}
    >
      <SettingsSection title="Recorded library entries">
        <SettingsBlock>
          {!connected && <p role="status" className={settingsHelp}>Reconnect to {hostName} to read its library.</p>}
          {connected && !page && !failed && <p role="status" className={settingsHelp}>Reading library from {hostName}…</p>}
          {failed && <p role="status" className={settingsHelp}>Could not read the library on {hostName}. It may be offline or need a newer Clubhouse.</p>}
          {page?.state === 'unavailable' && (
            <p role="status" className={settingsHelp}>Library metadata on {hostName} is unavailable ({page.reason}). Reload to try again.</p>
          )}
          {page?.state === 'recorded' && (
            <div className="space-y-3">
              <p className={settingsHelp}>
                {page.total === 0
                  ? 'No recorded entries in this category.'
                  : `Showing entries ${page.offset + 1} to ${page.offset + page.rows.length} of ${page.total}.`}
              </p>
              <ul className="divide-y divide-surface-0">
                {page.rows.map((row) => (
                  <li key={row.id} className="py-2 text-xs break-words">
                    <div className="text-[13px] text-ctp-text">{row.name}</div>
                    <div className={settingsHelp}>
                      {row.id}, {row.revision === null ? 'no recorded revision' : `revision ${row.revision}`}, {row.builtin ? 'built-in' : row.source}
                    </div>
                    {row.description !== null && <p className="mt-1 text-xs text-ctp-subtext1 whitespace-pre-wrap">{row.description}</p>}
                  </li>
                ))}
              </ul>
              {(page.offset > 0 || page.next !== null) && (
                <div className="flex items-center gap-2">
                  <Button
                    kind="ghost"
                    disabled={page.offset === 0}
                    onClick={() => setQuery({ kind: page.kind, offset: page.offset - MANAGED_LIBRARY_LIMITS.pageSize, selection: page.selection })}
                  >
                    Previous page
                  </Button>
                  <Button
                    kind="ghost"
                    disabled={page.next === null}
                    onClick={() => { if (page.next !== null) setQuery({ kind: page.kind, offset: page.next, selection: page.selection }); }}
                  >
                    Next page
                  </Button>
                </div>
              )}
            </div>
          )}
        </SettingsBlock>
      </SettingsSection>

      <SettingsSection title="Editing library parts">
        <SettingsField label="Create, edit or delete" help={remoteChannelReason('managed:update-part', hostName)} disabled />
        <SettingsField label="Delete part" help={remoteChannelReason('managed:delete-part', hostName)} disabled />
      </SettingsSection>
    </SettingsPage>
  );
}

function formatPrefValue(v: string | boolean): string {
  if (typeof v === 'boolean') return v ? 'On' : 'Off';
  return v === '' ? 'Empty' : v;
}

function describePreference(pref: EditorTextPreference | ClipboardPreference): string {
  if (pref.resolved.state === 'resolved') return formatPrefValue(pref.resolved.value);
  if (pref.stored.state === 'stored') return formatPrefValue(pref.stored.value);
  return 'Unavailable';
}

function useOtherAppPreferences(fingerprint: string, connected: boolean) {
  const [value, setValue] = useState<OtherAppPreferences | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, reload] = useState(0);

  useEffect(() => {
    let current = true;
    setValue(null);
    setFailed(false);
    if (!connected) return () => { current = false; };
    void window.clubhouse.annexClient.getOtherAppPreferences(fingerprint).then(
      (answer) => {
        if (!current) return;
        if (isOtherAppPreferences(answer)) setValue(answer);
        else setFailed(true);
      },
      () => { if (current) setFailed(true); },
    );
    return () => { current = false; };
  }, [fingerprint, connected, attempt]);

  return { value, failed, reload: () => reload((n) => n + 1) };
}

export function RemoteEditorSettingsView({ fingerprint, hostName, connected }: RemotePageProps) {
  const { value, failed, reload } = useOtherAppPreferences(fingerprint, connected);

  return (
    <SettingsPage
      title="External editor"
      description="Read-only external editor preferences from this computer."
      actions={<Button kind="ghost" disabled={!connected} onClick={reload}>Refresh</Button>}
      testId="remote-editor-settings"
    >
      {!connected && <p role="status" className={`${settingsHelp} mt-3`}>Reconnect to {hostName} to read its editor preferences.</p>}
      {connected && !value && !failed && <p role="status" className={`${settingsHelp} mt-3`}>Reading editor preferences from {hostName}…</p>}
      {failed && <p role="status" className={`${settingsHelp} mt-3`}>Could not read editor preferences on {hostName}. It may be offline or need a newer Clubhouse.</p>}

      <SettingsSection title="Editor">
        {value?.editor.state === 'unavailable' ? (
          <SettingsBlock>
            <p role="status" className={settingsHelp}>Editor preferences on {hostName} are unavailable ({value.editor.reason}).</p>
          </SettingsBlock>
        ) : value ? (
          <>
            <SettingsField label="Editor name" help={remoteControlReason('app.editor.preset', hostName)}>
              <span className="text-xs text-ctp-subtext1">{describePreference(value.editor.editorName)}</span>
            </SettingsField>
            <SettingsField label="Editor command" help={remoteControlReason('app.editor.custom-command', hostName)}>
              <span className="text-xs text-ctp-subtext1 font-mono break-all">{describePreference(value.editor.editorCommand)}</span>
            </SettingsField>
          </>
        ) : (
          <SettingsField label="External editor" help={remoteControlReason('app.editor.preset', hostName)} disabled />
        )}
      </SettingsSection>

      <SettingsSection title="HTML previews">
        <SettingsField
          label="Remembered remote content choices"
          help={remoteControlReason('app.editor.html-preview-choices', hostName)}
          disabled
        />
      </SettingsSection>
    </SettingsPage>
  );
}

export function RemoteKeyboardShortcutsSettingsView({ fingerprint, hostName, connected }: RemotePageProps) {
  const { value, failed, reload } = useOtherAppPreferences(fingerprint, connected);

  return (
    <SettingsPage
      title="Keyboard shortcuts"
      description="Keyboard bindings and clipboard compatibility."
      actions={<Button kind="ghost" disabled={!connected} onClick={reload}>Refresh</Button>}
      testId="remote-keyboard-shortcuts-settings"
    >
      <SettingsSection title="Clipboard">
        {!connected && (
          <SettingsBlock>
            <p role="status" className={settingsHelp}>Reconnect to {hostName} to read its clipboard preference.</p>
          </SettingsBlock>
        )}
        {connected && !value && !failed && (
          <SettingsBlock>
            <p role="status" className={settingsHelp}>Reading clipboard preference from {hostName}…</p>
          </SettingsBlock>
        )}
        {failed && (
          <SettingsBlock>
            <p role="status" className={settingsHelp}>Could not read clipboard preference on {hostName}.</p>
          </SettingsBlock>
        )}
        {value?.clipboard.state === 'unavailable' && (
          <SettingsBlock>
            <p role="status" className={settingsHelp}>Clipboard preference on {hostName} is unavailable ({value.clipboard.reason}).</p>
          </SettingsBlock>
        )}
        {value?.clipboard.state === 'recorded' && (
          <SettingsField label="Clipboard compatibility" help={remoteControlReason('app.keyboard-shortcuts.clipboard-compat', hostName)}>
            <span className="text-xs text-ctp-subtext1">{describePreference(value.clipboard.clipboardCompat)}</span>
          </SettingsField>
        )}
      </SettingsSection>

      <SettingsSection title="Shortcuts">
        <SettingsField
          label="App and plugin shortcuts"
          help={remoteControlReason('app.keyboard-shortcuts.app-binding', hostName)}
          disabled
        />
      </SettingsSection>
    </SettingsPage>
  );
}

export function RemoteNotificationsSettingsView({ fingerprint, hostName, connected, generation }: RemotePageProps) {
  const lifetime = useRemoteHumanLifetime(fingerprint);
  const [packs, setPacks] = useState<SoundPackInfo[] | null>(null);
  const [packsError, setPacksError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const packsAttemptRef = useRef(0);

  const loadPacks = useCallback(async () => {
    if (!connected) return;
    const attempt = ++packsAttemptRef.current;
    setPacksError(null);
    try {
      const res = await window.clubhouse.annexClient.appListSoundPacks(fingerprint);
      if (attempt !== packsAttemptRef.current) return;
      setPacks(Array.isArray(res?.packs) ? res.packs : []);
    } catch {
      if (attempt !== packsAttemptRef.current) return;
      setPacksError(`Could not read installed sound packs on ${hostName}.`);
    }
  }, [fingerprint, hostName, connected]);

  useEffect(() => {
    packsAttemptRef.current++;
    setPacks(null);
    setPacksError(null);
    setConfirmDeleteId(null);
    if (connected) void loadPacks();
    return () => { packsAttemptRef.current++; };
  }, [fingerprint, connected, generation, loadPacks]);

  const handleDeletePack = async (packId: string) => {
    if (!connected || deletingId) return;
    setDeletingId(packId);
    setPacksError(null);
    try {
      await window.clubhouse.annexClient.appDeleteSoundPack(fingerprint, packId);
      setConfirmDeleteId(null);
      await loadPacks();
    } catch {
      setPacksError(`Could not delete sound pack "${packId}" on ${hostName}.`);
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <SettingsPage
      title="Notifications & alerts"
      description="Read-only notification preferences and sound pack management."
      testId="remote-notifications-settings"
    >
      {connected ? (
        <RemoteNotificationSettings key={fingerprint} host={fingerprint} name={hostName} />
      ) : (
        <SettingsSection title="Notification preferences">
          <SettingsBlock>
            <p role="status" className={settingsHelp}>Reconnect to {hostName} to read its notification preferences.</p>
          </SettingsBlock>
        </SettingsSection>
      )}

      <SettingsSection title="Installed sound packs">
        {packsError && <p role="alert" className={settingsError}>{packsError}</p>}
        {connected && packs && packs.length === 0 && (
          <SettingsBlock>
            <p className={settingsHelp}>No sound packs installed on {hostName}.</p>
          </SettingsBlock>
        )}
        {connected && packs && packs.map((pack) => (
          <SettingsField
            key={pack.id}
            label={pack.name}
            help={`${pack.source === 'plugin' ? 'Plugin pack' : 'User pack'} · ${Object.keys(pack.sounds).length} sound(s)`}
          >
            {pack.source === 'user' && (
              confirmDeleteId === pack.id ? (
                <div className="flex items-center gap-2">
                  <Button kind="danger" disabled={deletingId !== null} onClick={() => void handleDeletePack(pack.id)}>
                    Confirm delete
                  </Button>
                  <Button kind="ghost" disabled={deletingId !== null} onClick={() => setConfirmDeleteId(null)}>
                    Cancel
                  </Button>
                </div>
              ) : (
                <Button kind="ghost" disabled={deletingId !== null} onClick={() => setConfirmDeleteId(pack.id)}>
                  Delete
                </Button>
              )
            )}
          </SettingsField>
        ))}
      </SettingsSection>

      <SettingsSection title="Sound packs">
        <SettingsBlock>
          <SoundPackImportPanel
            key={fingerprint}
            host={fingerprint}
            label={hostName}
            generation={lifetime}
            connected={connected}
          />
        </SettingsBlock>
      </SettingsSection>

      <SettingsSection title="Local only settings">
        <SettingsField
          label="Editing notifications, badges and active sound packs"
          help={remoteSurfaceReason('app.notifications', hostName)}
          disabled
        />
      </SettingsSection>
    </SettingsPage>
  );
}

export function RemotePluginsSettingsView({ fingerprint, hostName, connected }: RemotePageProps) {
  const [marketplaceOpen, setMarketplaceOpen] = useState(false);

  return (
    <SettingsPage
      title="Plugins"
      description="Install marketplace plugins on this computer."
      testId="remote-plugins-settings"
    >
      <SettingsSection title="Plugin Marketplace">
        <SettingsField
          label="Install from marketplace"
          help={`Browse and install marketplace plugins onto ${hostName}.`}
        >
          <Button disabled={!connected} onClick={() => setMarketplaceOpen(true)}>
            Open Marketplace
          </Button>
        </SettingsField>
      </SettingsSection>

      <SettingsSection title="Installed plugins">
        <SettingsField
          label="Installed plugins and webview permissions"
          help={remoteSurfaceReason('app.plugins', hostName)}
          disabled
        />
      </SettingsSection>

      {marketplaceOpen && (
        <RemotePluginMarketplaceDialog
          key={fingerprint}
          host={fingerprint}
          hostLabel={hostName}
          hostSelector={null}
          onClose={() => setMarketplaceOpen(false)}
        />
      )}
    </SettingsPage>
  );
}

export function RemoteGoobersSettingsView({ fingerprint, hostName, connected }: RemotePageProps) {
  const lifetime = useRemoteHumanLifetime(fingerprint);

  return (
    <SettingsPage
      title="Goobers"
      description="Instance root folder and daemon configuration."
      testId="remote-goobers-settings"
    >
      <SettingsSection title="Instance root">
        <SettingsBlock>
          <FolderSettingsPanel
            key={fingerprint}
            host={fingerprint}
            label={hostName}
            generation={lifetime}
            connected={connected}
          />
        </SettingsBlock>
      </SettingsSection>

      <SettingsSection title="Local only settings">
        <SettingsField label="Binary path" help={remoteControlReason('app.goobers.binary', hostName)} disabled />
        <SettingsField label="Auto-connect" help={remoteControlReason('app.goobers.auto-connect', hostName)} disabled />
        <SettingsField label="Manage daemon" help={remoteControlReason('app.goobers.manage-daemon', hostName)} disabled />
      </SettingsSection>
    </SettingsPage>
  );
}

const LOG_RETENTION_LABELS: Record<LogRetention, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  unlimited: 'Unlimited',
};

function describeLogRetention(tier: LogRetention): string {
  const { retentionDays, maxTotalBytes } = LOG_RETENTION_TIERS[tier];
  if (retentionDays === 0 && maxTotalBytes === 0) return 'No limits on age or size';
  return `${retentionDays} days, up to ${Math.round(maxTotalBytes / (1024 * 1024))} MB`;
}

interface PendingRemoteTelemetryConfirm {
  needs: TelemetryConfirmation[];
  host?: string;
  hosts?: string[];
  panel: 'azure' | 'otlp';
  retry: (ack: RemoteTelemetrySaveAcknowledgements) => Promise<RemoteTelemetryEnableResult>;
  onSuccess: () => void;
}

export function RemoteLoggingSettingsView({ fingerprint, hostName, connected, generation }: RemotePageProps) {
  const controller = useRemoteAppSettings(fingerprint, hostName, connected, generation);
  const [loggingData, setLoggingData] = useState<RemoteLoggingSettingsResponse | null>(null);
  const [namespaces, setNamespaces] = useState<string[]>([]);
  const [loadingLogging, setLoadingLogging] = useState(false);
  const [savingLogging, setSavingLogging] = useState(false);
  const [loggingError, setLoggingError] = useState<string | null>(null);
  const loggingAttemptRef = useRef(0);

  const [telemetryStatus, setTelemetryStatus] = useState<RemoteTelemetryStatus | null>(null);
  const [loadingTelemetry, setLoadingTelemetry] = useState(false);
  const [savingTelemetry, setSavingTelemetry] = useState(false);
  const [telemetryError, setTelemetryError] = useState<{ panel: 'azure' | 'otlp'; message: string } | null>(null);
  const [telemetryConfirm, setTelemetryConfirm] = useState<PendingRemoteTelemetryConfirm | null>(null);
  const [azureConnectionString, setAzureConnectionString] = useState('');
  const [replacingAzure, setReplacingAzure] = useState(false);
  const [otlpEndpoint, setOtlpEndpoint] = useState('');
  const [otlpHeaders, setOtlpHeaders] = useState<Array<{ name: string; value: string }>>([]);
  const [replacingOtlp, setReplacingOtlp] = useState(false);
  const telemetryAttemptRef = useRef(0);
  const telemetryMutationAttemptRef = useRef(0);

  const loadLogging = useCallback(async () => {
    if (!connected) return;
    const attempt = ++loggingAttemptRef.current;
    setLoadingLogging(true);
    setLoggingError(null);
    try {
      const [settingsRes, nsRes] = await Promise.all([
        window.clubhouse.annexClient.appGetLoggingSettings(fingerprint),
        window.clubhouse.annexClient.appGetLoggingNamespaces(fingerprint),
      ]);
      if (attempt !== loggingAttemptRef.current) return;
      setLoggingData(settingsRes);
      setNamespaces(Array.isArray(nsRes?.namespaces) ? nsRes.namespaces : []);
    } catch {
      if (attempt !== loggingAttemptRef.current) return;
      setLoggingError(`Could not read logging settings on ${hostName}.`);
    } finally {
      if (attempt === loggingAttemptRef.current) setLoadingLogging(false);
    }
  }, [fingerprint, hostName, connected]);

  const loadTelemetry = useCallback(async () => {
    if (!connected) return;
    const attempt = ++telemetryAttemptRef.current;
    setLoadingTelemetry(true);
    try {
      const status = await window.clubhouse.annexClient.appGetTelemetryStatus(fingerprint);
      if (attempt !== telemetryAttemptRef.current) return;
      setTelemetryStatus(status);
    } catch {
      if (attempt !== telemetryAttemptRef.current) return;
      setTelemetryStatus(null);
    } finally {
      if (attempt === telemetryAttemptRef.current) setLoadingTelemetry(false);
    }
  }, [fingerprint, connected]);

  useEffect(() => {
    loggingAttemptRef.current++;
    telemetryAttemptRef.current++;
    telemetryMutationAttemptRef.current++;
    setLoggingData(null);
    setNamespaces([]);
    setLoggingError(null);
    setTelemetryStatus(null);
    setSavingTelemetry(false);
    setTelemetryError(null);
    setTelemetryConfirm(null);
    setAzureConnectionString('');
    setReplacingAzure(false);
    setOtlpEndpoint('');
    setOtlpHeaders([]);
    setReplacingOtlp(false);
    if (connected) {
      void loadLogging();
      void loadTelemetry();
    }
    return () => {
      loggingAttemptRef.current++;
      telemetryAttemptRef.current++;
      telemetryMutationAttemptRef.current++;
    };
  }, [fingerprint, connected, generation, loadLogging, loadTelemetry]);

  // Refresh telemetry presence/enabled status after catalog toggle changes (e.g. turning Azure/OTLP on).
  const settingsRevision = controller.settings?.revision;
  useEffect(() => {
    if (connected && settingsRevision) void loadTelemetry();
  }, [connected, settingsRevision, loadTelemetry]);

  const applyLoggingPatch = async (patch: Omit<RemoteLoggingSettingsPatch, 'expectedRevision'>) => {
    if (!loggingData || !connected || savingLogging) return;
    setSavingLogging(true);
    setLoggingError(null);
    try {
      const updated = await window.clubhouse.annexClient.appSaveLoggingSettings(fingerprint, {
        expectedRevision: loggingData.revision,
        ...patch,
      });
      setLoggingData(updated);
    } catch {
      setLoggingError(`Could not save logging settings on ${hostName}. Refresh and try again.`);
    } finally {
      setSavingLogging(false);
    }
  };

  const runTelemetryMutation = async (
    panel: 'azure' | 'otlp',
    run: (ack?: RemoteTelemetrySaveAcknowledgements) => Promise<RemoteTelemetryEnableResult>,
    options: { hostForConfirm?: string; ack?: RemoteTelemetrySaveAcknowledgements; onSuccess: () => void },
  ) => {
    if (!connected || savingTelemetry) return;
    const attempt = ++telemetryMutationAttemptRef.current;
    setSavingTelemetry(true);
    setTelemetryError(null);
    try {
      const result = await run(options.ack);
      if (attempt !== telemetryMutationAttemptRef.current) return;
      if (result.status) setTelemetryStatus(result.status);
      if (result.ok) {
        options.onSuccess();
        controller.reload();
        return;
      }
      if ('needs' in result) {
        setTelemetryConfirm({
          needs: result.needs,
          host: options.hostForConfirm,
          hosts: options.hostForConfirm ? [options.hostForConfirm] : undefined,
          panel,
          retry: run,
          onSuccess: options.onSuccess,
        });
        return;
      }
      const errMessage = 'message' in result && typeof result.message === 'string' && result.message
        ? result.message
        : `Could not update telemetry settings on ${hostName}.`;
      setTelemetryError({ panel, message: errMessage });
    } catch {
      if (attempt !== telemetryMutationAttemptRef.current) return;
      setTelemetryError({ panel, message: `Could not update telemetry settings on ${hostName}.` });
    } finally {
      if (attempt === telemetryMutationAttemptRef.current) setSavingTelemetry(false);
    }
  };

  const handleConfirmTelemetry = (ack: TelemetryAcknowledgements) => {
    if (!telemetryConfirm) return;
    const pending = telemetryConfirm;
    setTelemetryConfirm(null);
    const saveAck: RemoteTelemetrySaveAcknowledgements = {
      ...(typeof ack.host === 'string' && ack.host.length > 0 ? { host: ack.host } : {}),
      ...(ack.weakStorage === true ? { weakStorage: true } : {}),
    };
    void runTelemetryMutation(pending.panel, pending.retry, {
      hostForConfirm: pending.host,
      ack: saveAck,
      onSuccess: pending.onSuccess,
    });
  };

  const saveRemoteAzure = () => {
    const cs = azureConnectionString;
    if (!cs.trim()) return;
    const targetHost = extractAzureConnectionStringHost(cs);
    void runTelemetryMutation(
      'azure',
      (ack) => (ack !== undefined
        ? window.clubhouse.annexClient.appSaveTelemetryAzure(fingerprint, cs, ack)
        : window.clubhouse.annexClient.appSaveTelemetryAzure(fingerprint, cs)),
      {
        hostForConfirm: targetHost,
        onSuccess: () => {
          setAzureConnectionString('');
          setReplacingAzure(false);
        },
      },
    );
  };

  const clearRemoteAzure = () => {
    void runTelemetryMutation(
      'azure',
      () => window.clubhouse.annexClient.appClearTelemetryAzure(fingerprint),
      {
        onSuccess: () => {
          setAzureConnectionString('');
          setReplacingAzure(false);
        },
      },
    );
  };

  const saveRemoteOtlp = () => {
    const ep = otlpEndpoint;
    if (!ep.trim()) return;
    const headersPayload = otlpHeaders.map(({ name, value }) => ({ name, value }));
    const targetHost = extractOtlpEndpointHost(ep);
    void runTelemetryMutation(
      'otlp',
      (ack) => (ack !== undefined
        ? window.clubhouse.annexClient.appSaveTelemetryOtlp(fingerprint, { endpoint: ep, headers: headersPayload }, ack)
        : window.clubhouse.annexClient.appSaveTelemetryOtlp(fingerprint, { endpoint: ep, headers: headersPayload })),
      {
        hostForConfirm: targetHost,
        onSuccess: () => {
          setOtlpEndpoint('');
          setOtlpHeaders([]);
          setReplacingOtlp(false);
        },
      },
    );
  };

  const clearRemoteOtlp = () => {
    void runTelemetryMutation(
      'otlp',
      () => window.clubhouse.annexClient.appClearTelemetryOtlp(fingerprint),
      {
        onSuccess: () => {
          setOtlpEndpoint('');
          setOtlpHeaders([]);
          setReplacingOtlp(false);
        },
      },
    );
  };

  const remoteBackfillApi: TelemetryBackfillApi = {
    backfillOffer: (dest) => window.clubhouse.annexClient.appGetTelemetryBackfillOffer(fingerprint, dest as TelemetryDestinationKind),
    backfillStatus: (dest) => window.clubhouse.annexClient.appGetTelemetryBackfillStatus(fingerprint, dest as TelemetryDestinationKind),
    backfillStart: (dest, range) => window.clubhouse.annexClient.appStartTelemetryBackfill(fingerprint, dest as TelemetryDestinationKind, range),
    backfillCancel: (dest) => window.clubhouse.annexClient.appCancelTelemetryBackfill(fingerprint, dest as TelemetryDestinationKind),
    backfillDismiss: (dest) => window.clubhouse.annexClient.appDismissTelemetryBackfill(fingerprint, dest as TelemetryDestinationKind),
  };

  const azureDest = telemetryStatus?.destinations.find((d) => d.id === 'azure');
  const otlpDest = telemetryStatus?.destinations.find((d) => d.id === 'otlp');
  const azureCatalogOn = controller.settings?.catalog.find((r) => r.key === 'telemetry.azure.enabled')?.effective === true;
  const otlpCatalogOn = controller.settings?.catalog.find((r) => r.key === 'telemetry.otlp.enabled')?.effective === true;
  const azureOn = azureDest?.enabled === true || azureCatalogOn;
  const otlpOn = otlpDest?.enabled === true || otlpCatalogOn;
  const backfillScope = `${fingerprint}:${generation}`;

  const busy = controller.busy || loadingLogging || savingLogging || loadingTelemetry || savingTelemetry;

  return (
    <SettingsPage
      title="Logging"
      description="Telemetry export switches, destination credentials, backfill, and local logging settings."
      actions={(
        <Button
          kind="ghost"
          disabled={!connected || busy}
          onClick={() => {
            controller.reload();
            void loadLogging();
            void loadTelemetry();
          }}
        >
          Refresh
        </Button>
      )}
      testId="remote-logging-settings"
    >
      <RemoteAppSettingsStatus hostName={hostName} connected={connected} controller={controller} />

      <SettingsSection title="Telemetry export">
        {telemetryStatus?.secureStorage === 'unavailable' && (
          <p className="text-xs text-ctp-warning mb-2" data-testid="remote-telemetry-storage-unavailable">
            Secure storage is not available on {hostName}, so a connection string or header values can&apos;t be saved.
          </p>
        )}

        <RemoteCatalogField settingKey="telemetry.azure.enabled" hostName={hostName} controller={controller} connected={connected} />
        {connected && telemetryStatus && (
          <div className="mb-4 space-y-2" data-testid="remote-telemetry-azure-controls">
            <TelemetryBackfillOffer
              destinationId="azure"
              label={azureDest?.label ?? 'Azure Application Insights'}
              on={connected && azureOn}
              backfillApi={remoteBackfillApi}
              computerName={hostName}
              scopeKey={backfillScope}
            />
            <label className="block text-xs text-ctp-overlay1" htmlFor="remote-telemetry-azure-cs">
              Azure connection string
            </label>
            {telemetryStatus.azure.configured && !replacingAzure ? (
              <div className="flex items-center gap-3">
                <span className="text-xs text-ctp-subtext1" data-testid="remote-telemetry-azure-saved">
                  Connection string saved
                </span>
                <Button kind="ghost" disabled={!connected || savingTelemetry} onClick={() => { setTelemetryError(null); setReplacingAzure(true); }}>
                  Replace
                </Button>
                <Button kind="ghost" disabled={!connected || savingTelemetry} onClick={clearRemoteAzure}>
                  Clear
                </Button>
              </div>
            ) : (
              <div className="flex gap-2">
                <input
                  id="remote-telemetry-azure-cs"
                  aria-label="Azure connection string"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  className={`${settingsInput} w-full`}
                  placeholder="InstrumentationKey=…;IngestionEndpoint=https://…"
                  value={azureConnectionString}
                  disabled={!connected || savingTelemetry}
                  onChange={(e) => setAzureConnectionString(e.target.value)}
                />
                <Button kind="ghost" disabled={!connected || savingTelemetry || !azureConnectionString.trim()} onClick={saveRemoteAzure}>
                  Save
                </Button>
                {replacingAzure && (
                  <Button
                    kind="ghost"
                    disabled={savingTelemetry}
                    onClick={() => {
                      setAzureConnectionString('');
                      setReplacingAzure(false);
                      setTelemetryError(null);
                    }}
                  >
                    Cancel
                  </Button>
                )}
              </div>
            )}
            {telemetryError?.panel === 'azure' && (
              <p className={settingsError} role="alert" data-testid="remote-telemetry-azure-error">{telemetryError.message}</p>
            )}
          </div>
        )}

        <RemoteCatalogField settingKey="telemetry.otlp.enabled" hostName={hostName} controller={controller} connected={connected} />
        {connected && telemetryStatus && (
          <div className="mb-4 space-y-2" data-testid="remote-telemetry-otlp-controls">
            <TelemetryBackfillOffer
              destinationId="otlp"
              label={otlpDest?.label ?? 'OpenTelemetry (OTLP)'}
              on={connected && otlpOn}
              backfillApi={remoteBackfillApi}
              computerName={hostName}
              scopeKey={backfillScope}
            />
            {telemetryStatus.otlp.configured && !replacingOtlp ? (
              <div className="flex items-center gap-3">
                <span className="text-xs text-ctp-subtext1" data-testid="remote-telemetry-otlp-saved">
                  OTLP destination saved
                </span>
                <Button kind="ghost" disabled={!connected || savingTelemetry} onClick={() => { setTelemetryError(null); setReplacingOtlp(true); }}>
                  Replace
                </Button>
                <Button kind="ghost" disabled={!connected || savingTelemetry} onClick={clearRemoteOtlp}>
                  Clear
                </Button>
              </div>
            ) : (
              <div className="space-y-2">
                <div>
                  <label className="block text-xs text-ctp-overlay1 mb-1" htmlFor="remote-telemetry-otlp-endpoint">
                    OTLP endpoint
                  </label>
                  <input
                    id="remote-telemetry-otlp-endpoint"
                    aria-label="OTLP endpoint"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    className={`${settingsInput} w-full`}
                    placeholder="https://…"
                    value={otlpEndpoint}
                    disabled={!connected || savingTelemetry}
                    onChange={(e) => setOtlpEndpoint(e.target.value)}
                  />
                  <p className="text-xs text-ctp-overlay1 mt-1">
                    HTTPS is required, except for a collector on {hostName}. Stored endpoints and headers are never re-displayed.
                  </p>
                </div>
                <div>
                  <div className="text-xs text-ctp-overlay1 mb-1">Headers</div>
                  <div className="space-y-2">
                    {otlpHeaders.map((h, i) => (
                      <div key={i} className="flex gap-2">
                        <input
                          aria-label={`OTLP header ${i + 1} name`}
                          className={`${settingsInput} w-full`}
                          placeholder="x-api-key"
                          spellCheck={false}
                          value={h.name}
                          disabled={!connected || savingTelemetry}
                          onChange={(e) => setOtlpHeaders(otlpHeaders.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
                        />
                        <input
                          aria-label={`OTLP header ${i + 1} value`}
                          type="password"
                          autoComplete="off"
                          className={`${settingsInput} w-full`}
                          placeholder="value"
                          value={h.value}
                          disabled={!connected || savingTelemetry}
                          onChange={(e) => setOtlpHeaders(otlpHeaders.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))}
                        />
                        <Button
                          kind="ghost"
                          aria-label={`Remove OTLP header ${i + 1}`}
                          disabled={savingTelemetry}
                          onClick={() => setOtlpHeaders(otlpHeaders.filter((_, j) => j !== i))}
                        >
                          Remove
                        </Button>
                      </div>
                    ))}
                  </div>
                  {otlpHeaders.length < MAX_OTLP_HEADERS && (
                    <Button
                      kind="ghost"
                      disabled={!connected || savingTelemetry}
                      onClick={() => setOtlpHeaders([...otlpHeaders, { name: '', value: '' }])}
                    >
                      Add header
                    </Button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Button kind="ghost" disabled={!connected || savingTelemetry || !otlpEndpoint.trim()} onClick={saveRemoteOtlp}>
                    Save OTLP
                  </Button>
                  {replacingOtlp && (
                    <Button
                      kind="ghost"
                      disabled={savingTelemetry}
                      onClick={() => {
                        setOtlpEndpoint('');
                        setOtlpHeaders([]);
                        setReplacingOtlp(false);
                        setTelemetryError(null);
                      }}
                    >
                      Cancel
                    </Button>
                  )}
                </div>
              </div>
            )}
            {telemetryError?.panel === 'otlp' && (
              <p className={settingsError} role="alert" data-testid="remote-telemetry-otlp-error">{telemetryError.message}</p>
            )}
          </div>
        )}

        <RemoteCatalogField settingKey="telemetry.framebriar.enabled" hostName={hostName} controller={controller} connected={connected} />
      </SettingsSection>

      <TelemetryConfirmDialog
        confirm={telemetryConfirm}
        computerName={hostName}
        busy={savingTelemetry}
        onCancel={() => setTelemetryConfirm(null)}
        onConfirm={handleConfirmTelemetry}
      />

      <SettingsSection title="Local logging">
        {!connected && <p role="status" className={settingsHelp}>Reconnect to {hostName} to read or change its logging settings.</p>}
        {connected && loadingLogging && !loggingData && <p role="status" className={settingsHelp}>Reading logging settings from {hostName}…</p>}
        {loggingError && <p role="alert" className={settingsError}>{loggingError}</p>}

        {loggingData && (
          <>
            <SettingsField
              label="Record locally"
              help={`Write the diagnostic log and local telemetry to the log folder on ${hostName}.`}
            >
              <Toggle
                aria-label="Record locally"
                checked={loggingData.settings.enabled}
                disabled={!connected || savingLogging}
                onChange={(v) => void applyLoggingPatch({ enabled: v })}
              />
            </SettingsField>

            <SettingsField label="Retention" help={describeLogRetention(loggingData.settings.retention)}>
              <select
                aria-label="Retention"
                value={loggingData.settings.retention}
                disabled={!connected || savingLogging || !loggingData.settings.enabled}
                onChange={(e) => void applyLoggingPatch({ retention: e.target.value as LogRetention })}
                className={`${settingsInput} cursor-pointer`}
              >
                {VALID_LOG_RETENTIONS.map((tier) => (
                  <option key={tier} value={tier}>{LOG_RETENTION_LABELS[tier]}</option>
                ))}
              </select>
            </SettingsField>

            <SettingsField label="Minimum level" help="Diagnostic lines below this level are not written.">
              <select
                aria-label="Minimum level"
                value={loggingData.settings.minLogLevel}
                disabled={!connected || savingLogging || !loggingData.settings.enabled}
                onChange={(e) => void applyLoggingPatch({ minLogLevel: e.target.value as LogLevel })}
                className={`${settingsInput} font-mono cursor-pointer`}
              >
                {VALID_LOG_LEVELS.map((level) => (
                  <option key={level} value={level}>{level}</option>
                ))}
              </select>
            </SettingsField>

            {namespaces.length > 0 && (
              <SettingsSection title="Namespaces" meta="Turn one off to stop writing its diagnostic lines.">
                {namespaces.map((ns) => (
                  <SettingsField key={ns} label={<span className="font-mono text-xs text-ctp-subtext1">{ns}</span>}>
                    <Toggle
                      aria-label={ns}
                      checked={loggingData.settings.namespaces[ns] !== false}
                      disabled={!connected || savingLogging || !loggingData.settings.enabled}
                      onChange={(v) => void applyLoggingPatch({ namespaces: { [ns]: v } })}
                    />
                  </SettingsField>
                ))}
              </SettingsSection>
            )}
          </>
        )}

        <SettingsField label="Log folder" help={remoteControlReason('app.logging.log-folder', hostName)} disabled />
      </SettingsSection>
    </SettingsPage>
  );
}

export function RemoteExperimentalSettingsView({ fingerprint, hostName, connected, generation }: RemotePageProps) {
  const controller = useRemoteAppSettings(fingerprint, hostName, connected, generation);

  return (
    <SettingsPage
      title="Experimental"
      description="Preview features on this computer. Restart Clubhouse on that computer after changing flags."
      actions={<Button kind="ghost" disabled={!connected || controller.busy} onClick={controller.reload}>Refresh</Button>}
      testId="remote-experimental-settings"
    >
      <RemoteAppSettingsStatus hostName={hostName} connected={connected} controller={controller} />

      <div className="mt-[22px]">
        <RemoteCatalogField settingKey="experimental.goobers" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="experimental.dispatcherDebug" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="experimental.antigravityProvider" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="app.restart" hostName={hostName} controller={controller} connected={connected} />
      </div>
    </SettingsPage>
  );
}

export function RemoteUsageSettingsView(props: RemotePageProps) {
  // Reset before painting another host or pairing generation. Remote evidence
  // lives only here; it never shares this computer's persisted quota cache.
  return <RemoteUsageSettingsContent key={`${props.fingerprint}:${props.generation}`} {...props} />;
}

function RemoteUsageSettingsContent({ fingerprint, hostName, connected, generation }: RemotePageProps) {
  const setSettingsSubPage = useUIStore((s) => s.setSettingsSubPage);
  const [days, setDays] = useState<UsageSummaryDays>(1);
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quotas, setQuotas] = useState<ShownQuotas>({});
  const [missed, setMissed] = useState<ReadonlySet<string>>(new Set());
  const usageAttemptRef = useRef(0);
  const missedAt = useRef(new Map<string, number>());

  const loadSummary = useCallback(async (targetDays: UsageSummaryDays, refreshQuota = false) => {
    if (!connected) return;
    const attempt = ++usageAttemptRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await window.clubhouse.annexClient.appGetUsageSummary(
        fingerprint,
        targetDays,
        refreshQuota ? { refreshQuota: true } : undefined,
      );
      if (attempt !== usageAttemptRef.current) return;
      setSummary(data);
      setQuotas((before) => {
        const next = { ...before };
        for (const provider of data.providers) {
          const shown = nextShownQuota(before[provider.id], provider.quota, Date.now(), provider);
          if (shown) next[provider.id] = shown;
        }
        return next;
      });
      const unread = PLAN_PROVIDERS.filter((p) => p.quotaKind === 'reader'
        && !isQuotaAnswer(data.providers.find((answer) => answer.id === p.id)?.quota)).map((p) => p.id);
      for (const id of unread) missedAt.current.set(id, Date.now());
      // A period change can return the same cached evidence after a failed
      // refresh. Keep its warning until an explicit retry or newer evidence.
      setMissed((before) => new Set([
        ...[...before].filter((id) => !data.providers.some((p) => p.id === id && isQuotaAnswer(p.quota)
          && (refreshQuota || Date.parse(p.quota?.asOf ?? '') > (missedAt.current.get(id) ?? -Infinity)))),
        ...unread,
      ]));
    } catch {
      if (attempt !== usageAttemptRef.current) return;
      missedAt.current = new Map(PLAN_PROVIDERS.map((p) => [p.id, Date.now()]));
      setMissed(new Set(PLAN_PROVIDERS.map((p) => p.id)));
      setError(`Could not read usage summary on ${hostName}.`);
    } finally {
      if (attempt === usageAttemptRef.current) setLoading(false);
    }
  }, [fingerprint, hostName, connected]);

  useEffect(() => {
    usageAttemptRef.current++;
    setSummary(null);
    setError(null);
    if (connected) void loadSummary(days, false);
    return () => { usageAttemptRef.current++; };
  }, [fingerprint, connected, generation, days, loadSummary]);

  return (
    <SettingsPage
      title="Usage"
      description="Provider quota and token use."
      actions={(
        <Button kind="ghost" disabled={!connected || loading} onClick={() => void loadSummary(days, true)}>
          Refresh
        </Button>
      )}
      testId="remote-usage-settings"
    >
      <UsagePlanLimits quotas={quotas} refreshing={loading} missed={missed} />

      <SettingsSection title="Provider usage summary">
        <SettingsField label="Window">
          <div role="radiogroup" aria-label="Usage window" className="flex gap-1">
            {USAGE_SUMMARY_DAYS.map((d) => (
              <Button
                key={d}
                kind={days === d ? 'primary' : 'ghost'}
                disabled={!connected}
                onClick={() => setDays(d)}
              >
                {d === 1 ? 'Today' : `Last ${d} days`}
              </Button>
            ))}
          </div>
        </SettingsField>

        <SettingsBlock>
          {!connected && <p role="status" className={settingsHelp}>Reconnect to {hostName} to read its usage summary.</p>}
          {connected && loading && !summary && <p role="status" className={settingsHelp}>Reading usage summary from {hostName}…</p>}
          {error && <p role="alert" className={settingsError}>{error}</p>}
          {summary && (
            <div className="space-y-3 text-xs">
              {!summary.linesRecorded && (
                <p role="status" className={settingsHelp}>
                  Usage logging is currently off on {hostName}, so new turns are not being recorded.
                </p>
              )}
              {summary.noLines && (
                <p role="status" className={settingsHelp}>
                  No usage lines were found on {hostName} since {summary.since}.
                </p>
              )}
              {summary.providers.map((provider) => (
                <SettingsField
                  key={provider.id}
                  label={provider.name}
                  help={provider.usage ? usageText(provider.usage) : 'No recorded turns in this period.'}
                />
              ))}
              {summary.roles.length > 0 && (
                <SettingsSection title="By role">
                  {summary.roles.map((row) => (
                    <SettingsField key={row.role} label={roleName(row.role)} help={usageText(row)} />
                  ))}
                </SettingsSection>
              )}
            </div>
          )}
        </SettingsBlock>
      </SettingsSection>

      <SettingsSection title="Available remotely">
        <SettingsField label="Dispatcher usage" help={`Today's reported Dispatcher usage for ${hostName} is on its Dispatcher page.`}>
          <Button kind="ghost" onClick={() => setSettingsSubPage('dispatcher')}>Open Dispatcher</Button>
        </SettingsField>
        <SettingsField label="Provider quota" help={`Helper provider quota for ${hostName} is on its Smart routing page.`}>
          <Button kind="ghost" onClick={() => setSettingsSubPage('smart-selection')}>Open Smart routing</Button>
        </SettingsField>
      </SettingsSection>
    </SettingsPage>
  );
}

export function RemoteFeedbackSettingsView({ fingerprint, hostName, connected, generation }: RemotePageProps) {
  const [status, setStatus] = useState<FeedbackStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const requestIdRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    const reqId = ++requestIdRef.current;
    if (!connected) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const next = await window.clubhouse.annexClient.appGetFeedbackStatus(fingerprint);
      if (requestIdRef.current !== reqId) return;
      setStatus(next);
    } catch {
      // telemetry-exempt: shown to the user
      if (requestIdRef.current !== reqId) return;
      setError(`Could not read feedback status from ${hostName}.`);
    } finally {
      if (requestIdRef.current === reqId) setLoading(false);
    }
  }, [connected, fingerprint, hostName]);

  useEffect(() => {
    setStatus(null);
    setBusy(false);
    setError(null);
    setMessage(null);
    void load();
  }, [load, generation]);

  const connect = async (e: React.FormEvent) => {
    e.preventDefault();
    const input = inputRef.current;
    const invitation = input?.value.trim() ?? '';
    // Clear the field at once: the invitation is single-use and never kept in the UI.
    if (input) input.value = '';
    if (!invitation || !connected || busy) return;
    const reqId = ++requestIdRef.current;
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const result = await window.clubhouse.annexClient.appConnectFeedback(fingerprint, invitation);
      if (requestIdRef.current !== reqId) return;
      setStatus(result.status);
      setMessage(result.connected ? `Connected on ${hostName}.` : connectFailedMessage(result.status.notice));
    } catch {
      // telemetry-exempt: shown to the user without echoing the invitation
      if (requestIdRef.current !== reqId) return;
      setMessage(`Couldn't connect on ${hostName}.`);
    } finally {
      if (requestIdRef.current === reqId) setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!connected || busy) return;
    const reqId = ++requestIdRef.current;
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const result = await window.clubhouse.annexClient.appDisconnectFeedback(fingerprint);
      if (requestIdRef.current !== reqId) return;
      setStatus(result.status);
      if (!result.forgotten) {
        setMessage(`Couldn't disconnect on ${hostName}. The saved access couldn't be removed from secure storage.`);
      } else if (result.revoked === false) {
        setMessage(`Disconnected on ${hostName}. The server couldn't be told; the access will lapse on its own.`);
      } else {
        setMessage(`Disconnected on ${hostName}.`);
      }
    } catch {
      // telemetry-exempt: shown to the user
      if (requestIdRef.current !== reqId) return;
      setMessage(`Couldn't disconnect on ${hostName}.`);
    } finally {
      if (requestIdRef.current === reqId) setBusy(false);
    }
  };

  const storageUnavailable = status ? !status.storage.available : false;
  const noticeText = status?.notice ? FEEDBACK_NOTICE_TEXT[status.notice] : null;
  const waiting = status ? status.outbox.pending - status.outbox.heldForEnrollment : 0;
  const needsSend = status ? savedReportsNeedSend(status.notice) : false;
  const rejected = status?.notice === 'enrollment-response-rejected';
  const expires = status?.expiresAt
    ? (() => {
      const t = Date.parse(status.expiresAt);
      return Number.isFinite(t) ? new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : null;
    })()
    : null;

  return (
    <SettingsPage
      title="Feedback"
      description={`Connect feedback, view status and manage held reports on ${hostName}. Screenshot capture stays on the computer where the window is shown.`}
      testId="remote-feedback-settings"
      actions={
        <Button kind="ghost" disabled={!connected || loading || busy} onClick={() => void load()}>
          Refresh
        </Button>
      }
    >
      {!connected && <p role="status" className={`${settingsHelp} mt-3`}>Reconnect to {hostName} to view its feedback status.</p>}
      {connected && loading && !status && <p role="status" className={`${settingsHelp} mt-3`}>Reading feedback status from {hostName}…</p>}
      {error && <p role="alert" className={`${settingsError} mt-3`}>{error}</p>}

      {status && (
        <>
          {storageUnavailable && (
            <p className="text-xs text-ctp-warning mt-3" data-testid="remote-feedback-storage-unavailable">
              Feedback on {hostName} needs its system keyring to keep credentials safe, and secure storage is not available right now.
            </p>
          )}
          {noticeText && (
            <p className="text-xs text-ctp-warning mt-3" role="status" data-testid="remote-feedback-notice">{noticeText}</p>
          )}

          <SettingsSection title="Connection">
            {status.connected ? (
              <SettingsField
                testId="remote-feedback-connected"
                label={`Connected on ${hostName}`}
                help={expires ? `Access expires ${expires}.` : undefined}
              >
                <Button
                  onClick={() => void disconnect()}
                  disabled={!connected || busy}
                  kind="ghost"
                >
                  Disconnect
                </Button>
              </SettingsField>
            ) : (
              <form onSubmit={(e) => void connect(e)} data-testid="remote-feedback-connect-form">
                <SettingsField
                  testId="remote-feedback-disconnected"
                  label="Invitation"
                  htmlFor="remote-feedback-invitation"
                  help={
                    status.enrolled && expires
                      ? `Previous access on ${hostName} expires ${expires}.`
                      : `Paste the invitation you were sent to connect feedback on ${hostName}.`
                  }
                >
                  <input
                    id="remote-feedback-invitation"
                    ref={inputRef}
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={!connected || busy || storageUnavailable}
                    placeholder="Paste the invitation you were sent"
                    className={`${settingsInput} w-[240px]`}
                  />
                  <Button
                    type="submit"
                    disabled={!connected || busy || storageUnavailable}
                    kind="primary"
                  >
                    Connect
                  </Button>
                </SettingsField>
              </form>
            )}

            {!status.connected && (status.enrolled || status.notice) && (
              <SettingsField
                testId="remote-feedback-enrolled"
                label={rejected ? 'Failed connection' : 'Saved access'}
                help={
                  rejected
                    ? `Feedback is not connected on ${hostName}. Disconnect clears this message, and saved reports stay on ${hostName}.`
                    : `Feedback access is saved on ${hostName}.`
                }
              >
                <Button
                  onClick={() => void disconnect()}
                  disabled={!connected || busy}
                  kind="ghost"
                >
                  Disconnect
                </Button>
              </SettingsField>
            )}
          </SettingsSection>

          {message && message !== noticeText && (
            <p className="text-xs text-ctp-subtext1 mt-2" role="status" data-testid="remote-feedback-message">{message}</p>
          )}

          <FeedbackHeldReports
            status={status}
            onStatus={setStatus}
            releaseHeld={(token) => window.clubhouse.annexClient.appReleaseHeldFeedback(fingerprint, token)}
            clearHeld={(token) => window.clubhouse.annexClient.appClearHeldFeedback(fingerprint, token)}
          />

          {(waiting > 0 || status.outbox.blocked > 0) && (
            <p className={`${settingsHelp} mt-2`} data-testid="remote-feedback-outbox">
              {waiting > 0 && !needsSend && `${waiting} ${waiting === 1 ? 'report is' : 'reports are'} saved and waiting to send on ${hostName}.`}
              {waiting > 0 && needsSend && `${waiting} ${waiting === 1 ? 'report is' : 'reports are'} saved on ${hostName} and cannot be sent yet.`}
              {status.outbox.blocked > 0 && ` ${status.outbox.blocked} could not be delivered and stay on ${hostName}.`}
            </p>
          )}
        </>
      )}
    </SettingsPage>
  );
}

export function RemoteReadOnlySettingsPage({
  title,
  description,
  fieldLabel,
  reason,
  testId,
}: {
  title: string;
  description: string;
  fieldLabel: string;
  reason: string;
  testId: string;
}) {
  return (
    <SettingsPage title={title} description={description} testId={testId}>
      <div className="mt-[22px]">
        <SettingsField label={fieldLabel} help={reason} disabled />
      </div>
    </SettingsPage>
  );
}

export function useRemotePageProps(satelliteId: string, hostName: string): RemotePageProps {
  const satellite = useAnnexClientStore((s) => s.satellites.find((sat) => sat.id === satelliteId));
  return {
    satelliteId,
    fingerprint: satellite?.fingerprint || satelliteId,
    hostName,
    connected: satellite?.state === 'connected' && !satellite?.needsPairing,
    generation: satellite?.connectionGeneration ?? 0,
  };
}
