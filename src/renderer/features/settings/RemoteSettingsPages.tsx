import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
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
  type RemoteOrchestratorSettingsResponse,
} from '../../../shared/remote-app-parity';
import { ACCESS_LEVELS, accessLabel, type AccessLevel } from '../../../shared/agent-access';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import type { RemoteAppSettingKey } from '../../../shared/remote-app-settings';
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
import { LOG_RETENTION_TIERS, type LogLevel, type LogRetention, type SpawnMode } from '../../../shared/types';
import { PLAN_PROVIDERS, UsagePlanLimits } from './UsagePlanLimits';
import { isQuotaAnswer, nextShownQuota, type ShownQuotas } from './usage-quota-cache';
import { USAGE_SUMMARY_DAYS, type UsageSummary, type UsageSummaryDays } from '../../../shared/usage-summary';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { FEEDBACK_NOTICE_TEXT, savedReportsNeedSend } from '../../stores/feedbackStore';
import { useUIStore } from '../../stores/uiStore';
import { answerOf, useRemoteRead, type RemoteConnection, type RemoteRead } from '../../hooks/useRemoteRead';
import { useRemoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { Button } from '../../components/Button';
import { Toggle } from '../../components/Toggle';
import { RemoteHelperRequests } from '../annex/RemoteHelperRequests';
import { FolderSettingsPanel } from './RemoteFolderSettings';
import { SelectedAvailability } from './RemoteHostAvailabilityPanel';
import { SelectedStartup } from './RemoteStartupStatusPanel';
import { RemoteAgentAppDefaults } from './RemoteAgentAppDefaults';
import { RemoteNotificationSettings } from './RemoteNotificationSettings';
import { ManagedTemplatesField } from './RemoteManagedTemplates';
import { RemoteHelpersSettingsView } from './RemoteHelpersSettingsView';
import { Recovery } from './RemotePairingRecoveryPanel';
import { RemotePluginMarketplaceDialog } from './RemotePluginMarketplaceDialog';
import { FeedbackHeldReports } from './FeedbackHeldReports';
import { TelemetryBackfillOffer, type TelemetryBackfillApi } from './TelemetryBackfillOffer';
import { TelemetryConfirmDialog } from './TelemetryConfirmDialog';
import { connectFailedMessage, formatDate } from './FeedbackSettingsView';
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

interface RemotePageProps extends RemoteConnection {
  satelliteId: string;
  hostName: string;
}

type Controller = ReturnType<typeof useRemoteAppSettings>;

const useHostSettings = (page: RemotePageProps) => useRemoteAppSettings(page.fingerprint, page.hostName, page.connected, page.generation);

const Status = ({ children }: { children: ReactNode }) => <p role="status" className={settingsHelp}>{children}</p>;

/** A page over the computer's settings catalog. Refresh reads the catalog and `reads` again. */
function CatalogPage({ page, controller, reads = [], children, ...head }: {
  page: RemotePageProps;
  controller: Controller;
  reads?: Array<Pick<RemoteRead<unknown>, 'loading' | 'saving' | 'reload'>>;
  title: string;
  description: string;
  testId: string;
  children: ReactNode;
}) {
  const busy = controller.busy || reads.some((read) => read.loading || read.saving);
  const refresh = () => {
    controller.reload();
    for (const read of reads) void read.reload();
  };
  return (
    <SettingsPage {...head} actions={<Button kind="ghost" disabled={!page.connected || busy} onClick={refresh}>Refresh</Button>}>
      <RemoteAppSettingsStatus hostName={page.hostName} connected={page.connected} controller={controller} />
      {children}
    </SettingsPage>
  );
}

/** Settings of the catalog, by key; with a label where the page names one differently. */
function CatalogFields({ page, controller, keys }: {
  page: RemotePageProps;
  controller: Controller;
  keys: ReadonlyArray<RemoteAppSettingKey | readonly [RemoteAppSettingKey, string]>;
}) {
  return keys.map((entry) => {
    const [key, label] = typeof entry === 'string' ? [entry] : entry;
    return <RemoteCatalogField key={key} settingKey={key} labelOverride={label} hostName={page.hostName} controller={controller} connected={page.connected} />;
  });
}

export function RemoteAboutSettingsView(page: RemotePageProps) {
  const { fingerprint, hostName, connected, generation } = page;
  const controller = useHostSettings(page);
  const lifetime = useRemoteHumanLifetime(fingerprint);
  const setSettingsSubPage = useUIStore((s) => s.setSettingsSubPage);

  return (
    <CatalogPage
      page={page}
      controller={controller}
      title="About"
      description="Host status, availability, folders and restart controls."
      testId="remote-about-settings"
    >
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
        <CatalogFields page={page} controller={controller} keys={['app.restart']} />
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
            <Status>Reconnect to {hostName} to read its availability.</Status>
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
    </CatalogPage>
  );
}

interface AgentDefaults {
  access: RemoteDefaultAccessResponse;
  headless: RemoteHeadlessSettingsResponse;
  orchestrators: RemoteOrchestratorSettingsResponse;
}

export function RemoteOrchestratorSettingsView(page: RemotePageProps) {
  const { fingerprint, hostName, connected, generation } = page;
  const controller = useHostSettings(page);
  const defaults = useRemoteRead<AgentDefaults>(page, async () => {
    const [access, headless, orchestrators] = await Promise.all([
      window.clubhouse.annexClient.appGetDefaultAccess(fingerprint),
      window.clubhouse.annexClient.appGetHeadlessSettings(fingerprint),
      window.clubhouse.annexClient.appGetOrchestratorSettings(fingerprint),
    ]);
    return { access, headless, orchestrators };
  }, `Could not read agent defaults on ${hostName}.`);
  const { access, headless, orchestrators } = defaults.value ?? {};
  const locked = !connected || defaults.saving;

  const save = (what: string, change: (now: AgentDefaults) => Promise<Partial<AgentDefaults>>) => {
    void defaults.save(async (now) => {
      const changed = await change(now);
      return (current) => ({ ...current, ...changed });
    },
      (err) => (err instanceof Error && err.message ? err.message : `Could not update ${what} on ${hostName}.`));
  };
  const toggleCli = (providerId: string, turnOn: boolean) => save('enabled CLIs', async ({ orchestrators: { settings, revision } }) => ({
    orchestrators: await window.clubhouse.annexClient.appSaveOrchestratorSettings(fingerprint, {
      expectedRevision: revision,
      enabled: [...settings.enabled.filter((id) => id !== providerId), ...(turnOn ? [providerId] : [])],
    }),
  }));
  const toggleHookServer = (providerId: string, enabled: boolean) => save('hook server setting', async (now) => ({
    orchestrators: await window.clubhouse.annexClient.appSetOrchestratorHookServer(fingerprint, {
      expectedRevision: now.orchestrators.revision,
      orchestratorId: providerId,
      enabled,
    }),
  }));

  return (
    <CatalogPage
      page={page}
      controller={controller}
      reads={[defaults]}
      title="Agents & CLIs"
      description="Chat view, per-CLI defaults and app agent preferences."
      testId="remote-orchestrators-settings"
    >
      {defaults.error && <p role="alert" className={`${settingsError} mt-3`}>{defaults.error}</p>}

      <SettingsSection title="Chat and view defaults">
        <CatalogFields
          page={page}
          controller={controller}
          keys={[
            ['experimental.chat', 'Chat view'], ['experimental.richChatContent', 'Rich chat content'],
            'chatRuntime.claude-code', 'chatRuntime.codex-cli', 'chatRuntime.copilot-cli', 'chatRuntime.antigravity-cli',
          ]}
        />
      </SettingsSection>

      <SettingsSection title="New agent defaults">
        {access && (
          <SettingsField label="Default access" help={`Starting access level for new agents created on ${hostName}.`}>
            <select
              aria-label="Default access"
              value={access.level}
              disabled={locked}
              onChange={(e) => {
                const level = e.target.value as AccessLevel;
                save('default access', async (now) => ({
                  access: await window.clubhouse.annexClient.appSetDefaultAccess(fingerprint, { expectedRevision: now.access.revision, level }),
                }));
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
              disabled={locked}
              onChange={(e) => {
                const defaultMode = e.target.value as SpawnMode;
                save('quick agent mode', async (now) => ({
                  headless: await window.clubhouse.annexClient.appSaveHeadlessSettings(fingerprint, { expectedRevision: now.headless.revision, defaultMode }),
                }));
              }}
              className={`${settingsInput} cursor-pointer`}
            >
              <option value="headless">Headless</option>
              <option value="interactive">Interactive</option>
            </select>
          </SettingsField>
        )}
      </SettingsSection>

      {orchestrators && (
        <SettingsSection title="CLIs and hook servers">
          {(orchestrators.registeredProviders ?? []).map((provider) => {
            const isEnabled = orchestrators.settings.enabled.includes(provider.id);
            const hookOn = orchestrators.settings.hookServerEnabled?.[provider.id] ?? Boolean(providerDescriptor(provider.id)?.hookServerDefaultEnabled);
            return (
              <SettingsField key={provider.id} label={provider.displayName}>
                <div className="flex items-center gap-3">
                  <Toggle
                    aria-label={`Enable ${provider.displayName}`}
                    checked={isEnabled}
                    disabled={locked}
                    onChange={(v) => toggleCli(provider.id, v)}
                  />
                  {isEnabled && (
                    <label className="flex items-center gap-1.5 text-xs text-ctp-subtext1">
                      <span>Hooks</span>
                      <Toggle
                        aria-label={`${provider.displayName} hook server`}
                        checked={hookOn}
                        disabled={locked}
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
            <Status>Reconnect to {hostName} to read its agent app defaults.</Status>
          </SettingsBlock>
        </SettingsSection>
      )}

      <SettingsSection title="Local only settings">
        <SettingsField label="Sleep idle chat agents after" help={remoteControlReason('app.orchestrators.chat-idle-timeout', hostName)} disabled />
      </SettingsSection>
    </CatalogPage>
  );
}

export function RemoteDisplaySettingsView(page: RemotePageProps) {
  const { fingerprint, hostName, connected } = page;
  const controller = useHostSettings(page);
  const theme = useRemoteRead(page, () => window.clubhouse.annexClient.appGetTheme(fingerprint), `Could not read theme settings on ${hostName}.`);
  const saveTheme = (themeId: string) => theme.save(
    async (now) => {
      const saved = await window.clubhouse.annexClient.appSaveTheme(fingerprint, { expectedRevision: now.revision, themeId });
      return () => saved;
    },
    `Could not save theme on ${hostName}. Refresh and try again.`,
  );

  return (
    <CatalogPage
      page={page}
      controller={controller}
      reads={[theme]}
      title="Display & UI"
      description="Layout and theme rendering preferences."
      testId="remote-display-settings"
    >
      <div className="mt-[22px]">
        {theme.error && <p role="alert" className={`${settingsError} mb-3`}>{theme.error}</p>}
        {theme.value && (
          <SettingsField label="Theme" help={`Color theme on ${hostName}.`}>
            <select
              aria-label="Theme"
              value={theme.value.settings.themeId}
              disabled={!connected || theme.saving}
              onChange={(e) => void saveTheme(e.target.value)}
              className={`${settingsInput} cursor-pointer`}
            >
              {theme.value.availableThemes.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}{t.source === 'plugin' ? ' (plugin)' : ''}
                </option>
              ))}
            </select>
          </SettingsField>
        )}
        <CatalogFields page={page} controller={controller} keys={['experimental.newChrome', ['experimental.themeGradients', 'Theme gradients & fonts'], 'app.restart']} />
      </div>

      <SettingsSection title="Local only settings">
        <SettingsField label="Idle projects" help={remoteControlReason('app.display.idle-projects', hostName)} disabled />
        <SettingsField label="Project and agent order" help={remoteControlReason('app.display.sidebar-order', hostName)} disabled />
      </SettingsSection>
    </CatalogPage>
  );
}

export function RemoteAnnexSettingsView(page: RemotePageProps) {
  const { fingerprint, hostName, connected } = page;
  const controller = useHostSettings(page);
  const lifetime = useRemoteHumanLifetime(fingerprint);
  const runtime = controller.settings?.annexRuntime;

  return (
    <CatalogPage
      page={page}
      controller={controller}
      title="Annex Network"
      description="Network switches, computer identity and pairing recovery."
      testId="remote-annex-settings"
    >
      <SettingsSection title="Network">
        <CatalogFields page={page} controller={controller} keys={['annex.on', 'annex.loopbackOnly', 'annex.acceptHandoffs']} />
        {runtime && (
          <SettingsField
            label="Effective listener scope"
            help={
              runtime.processRestricted
                ? 'The host process restricts its listening scope.'
                : runtime.serverListening === false
                  ? 'The secure server is not listening.'
                  : undefined
            }
          >
            <span className="text-xs text-ctp-subtext1 font-mono">
              {runtime.effectiveScope.replace(/_/g, ' ')}
            </span>
          </SettingsField>
        )}
      </SettingsSection>

      <SettingsSection title="Identity">
        <CatalogFields page={page} controller={controller} keys={['annex.alias', 'annex.color', 'annex.reachableAs']} />
      </SettingsSection>

      <SettingsSection title="Help another device pair">
        <SettingsBlock>
          {connected ? (
            <Recovery key={`${fingerprint}:${lifetime}`} host={fingerprint} name={hostName} />
          ) : (
            <Status>Reconnect to {hostName} before requesting a pairing code.</Status>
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
        <CatalogFields page={page} controller={controller} keys={['annex.reset']} />
      </SettingsSection>
    </CatalogPage>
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
          <Status>Reconnect to {hostName} to manage its templates.</Status>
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

export function RemoteManagedPartLibraryView({ kind, ...page }: RemotePageProps & { kind: Exclude<ManagedLibraryKind, 'template'> }) {
  const { fingerprint, hostName, connected } = page;
  const [query, setQuery] = useState<ManagedLibraryQuery>({ kind });
  const library = useRemoteRead(page, () => answerOf(
    window.clubhouse.annexClient.getManagedLibrary(fingerprint, query),
    (value): value is ManagedLibraryPage => isManagedLibraryPage(value)
      && (value.state === 'unavailable'
        || (value.kind === query.kind && value.offset === (query.offset ?? 0)
          && (query.selection === undefined || value.selection === query.selection))),
  ), `Could not read the library on ${hostName}. It may be offline or need a newer Clubhouse.`, JSON.stringify(query));
  const shown = lastAnswer(library);
  const refresh = () => {
    if (query.offset === undefined) void library.reload();
    else setQuery({ kind });
  };

  return (
    <SettingsPage
      {...PART_TITLES[kind]}
      actions={<Button kind="ghost" disabled={!connected} onClick={refresh}>Refresh</Button>}
      testId={`remote-managed-${kind}-settings`}
    >
      <SettingsSection title="Recorded library entries">
        <SettingsBlock>
          {!connected && <Status>Reconnect to {hostName} to read its library.</Status>}
          {connected && !shown && !library.error && <Status>Reading library from {hostName}…</Status>}
          {library.error && <Status>{library.error}</Status>}
          {shown?.state === 'unavailable' && (
            <Status>Library metadata on {hostName} is unavailable ({shown.reason}). Reload to try again.</Status>
          )}
          {shown?.state === 'recorded' && (
            <div className="space-y-3">
              <p className={settingsHelp}>
                {shown.total === 0
                  ? 'No recorded entries in this category.'
                  : `Showing entries ${shown.offset + 1} to ${shown.offset + shown.rows.length} of ${shown.total}.`}
              </p>
              <ul className="divide-y divide-surface-0">
                {shown.rows.map((row) => (
                  <li key={row.id} className="py-2 text-xs break-words">
                    <div className="text-[13px] text-ctp-text">{row.name}</div>
                    <div className={settingsHelp}>
                      {row.id}, {row.revision === null ? 'no recorded revision' : `revision ${row.revision}`}, {row.builtin ? 'built-in' : row.source}
                    </div>
                    {row.description !== null && <p className="mt-1 text-xs text-ctp-subtext1 whitespace-pre-wrap">{row.description}</p>}
                  </li>
                ))}
              </ul>
              {(shown.offset > 0 || shown.next !== null) && (
                <div className="flex items-center gap-2">
                  <Button
                    kind="ghost"
                    disabled={shown.offset === 0}
                    onClick={() => setQuery({ kind, offset: shown.offset - MANAGED_LIBRARY_LIMITS.pageSize, selection: shown.selection })}
                  >
                    Previous page
                  </Button>
                  <Button
                    kind="ghost"
                    disabled={shown.next === null}
                    onClick={() => { if (shown.next !== null) setQuery({ kind, offset: shown.next, selection: shown.selection }); }}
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

/** Only what the last read answered: nothing is shown while it is read again or after that failed. */
const lastAnswer = <T,>(read: RemoteRead<T>): T | null => (read.loading || read.error ? null : read.value);

function useOtherAppPreferences(page: RemotePageProps, failed: string) {
  const read = useRemoteRead(page, () => answerOf<OtherAppPreferences>(
    window.clubhouse.annexClient.getOtherAppPreferences(page.fingerprint), isOtherAppPreferences,
  ), failed);
  return { ...read, value: lastAnswer(read) };
}

export function RemoteEditorSettingsView(page: RemotePageProps) {
  const { hostName, connected } = page;
  const { value, error, loading, reload } = useOtherAppPreferences(page, `Could not read editor preferences on ${hostName}. It may be offline or need a newer Clubhouse.`);

  return (
    <SettingsPage
      title="External editor"
      description="Read-only external editor preferences from this computer."
      actions={<Button kind="ghost" disabled={!connected} onClick={() => void reload()}>Refresh</Button>}
      testId="remote-editor-settings"
    >
      {!connected && <p role="status" className={`${settingsHelp} mt-3`}>Reconnect to {hostName} to read its editor preferences.</p>}
      {loading && <p role="status" className={`${settingsHelp} mt-3`}>Reading editor preferences from {hostName}…</p>}
      {error && <p role="status" className={`${settingsHelp} mt-3`}>{error}</p>}

      <SettingsSection title="Editor">
        {value?.editor.state === 'unavailable' ? (
          <SettingsBlock>
            <Status>Editor preferences on {hostName} are unavailable ({value.editor.reason}).</Status>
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

export function RemoteKeyboardShortcutsSettingsView(page: RemotePageProps) {
  const { hostName, connected } = page;
  const { value, error, loading, reload } = useOtherAppPreferences(page, `Could not read clipboard preference on ${hostName}.`);
  const clipboard = value?.clipboard;
  const status = !connected ? `Reconnect to ${hostName} to read its clipboard preference.`
    : loading ? `Reading clipboard preference from ${hostName}…`
      : error ?? (clipboard?.state === 'unavailable' ? `Clipboard preference on ${hostName} is unavailable (${clipboard.reason}).` : null);

  return (
    <SettingsPage
      title="Keyboard shortcuts"
      description="Keyboard bindings and clipboard compatibility."
      actions={<Button kind="ghost" disabled={!connected} onClick={() => void reload()}>Refresh</Button>}
      testId="remote-keyboard-shortcuts-settings"
    >
      <SettingsSection title="Clipboard">
        {status && <SettingsBlock><Status>{status}</Status></SettingsBlock>}
        {clipboard?.state === 'recorded' && (
          <SettingsField label="Clipboard compatibility" help={remoteControlReason('app.keyboard-shortcuts.clipboard-compat', hostName)}>
            <span className="text-xs text-ctp-subtext1">{describePreference(clipboard.clipboardCompat)}</span>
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

export function RemoteNotificationsSettingsView({ fingerprint, hostName, connected }: RemotePageProps) {
  return (
    <SettingsPage
      title="Notifications & alerts"
      description="Read-only notification preferences."
      testId="remote-notifications-settings"
    >
      {connected ? (
        <RemoteNotificationSettings key={fingerprint} host={fingerprint} name={hostName} />
      ) : (
        <SettingsSection title="Notification preferences">
          <SettingsBlock>
            <Status>Reconnect to {hostName} to read its notification preferences.</Status>
          </SettingsBlock>
        </SettingsSection>
      )}

      <SettingsSection title="Local only settings">
        <SettingsField
          label="Editing notifications and badges"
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

type TelemetryPanel = 'azure' | 'otlp';
type TelemetryChange = (...ack: [] | [RemoteTelemetrySaveAcknowledgements]) => Promise<RemoteTelemetryEnableResult>;

const TELEMETRY_PANELS: Record<TelemetryPanel, { label: string; saved: string }> = {
  azure: { label: 'Azure Application Insights', saved: 'Connection string saved' },
  otlp: { label: 'OpenTelemetry (OTLP)', saved: 'OTLP destination saved' },
};

/** Where the computer sends telemetry. Stored credentials are never shown, only replaced or cleared. */
function RemoteTelemetryExport({ page, controller, telemetry }: {
  page: RemotePageProps;
  controller: Controller;
  telemetry: RemoteRead<RemoteTelemetryStatus | null>;
}) {
  const { fingerprint, hostName, connected, generation } = page;
  const status = connected ? telemetry.value : null;
  const [failure, setFailure] = useState<{ panel: TelemetryPanel; message: string } | null>(null);
  const [confirm, setConfirm] = useState<{ needs: TelemetryConfirmation[]; host?: string; retry: (ack: RemoteTelemetrySaveAcknowledgements) => void } | null>(null);
  const [replacing, setReplacing] = useState({ azure: false, otlp: false });
  const [connectionString, setConnectionString] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [headers, setHeaders] = useState<Array<{ name: string; value: string }>>([]);
  const locked = !connected || telemetry.saving;
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  const stopEditing = (panel: TelemetryPanel) => {
    if (panel === 'azure') setConnectionString('');
    else { setEndpoint(''); setHeaders([]); }
    setReplacing((now) => ({ ...now, [panel]: false }));
  };
  const change = (panel: TelemetryPanel, run: TelemetryChange, host?: string, ...ack: Parameters<TelemetryChange>) => {
    const failed = `Could not update telemetry settings on ${hostName}.`;
    setFailure(null);
    void telemetry.save(async () => {
      try {
        const result = await run(...ack);
        if (result.ok) {
          stopEditing(panel);
          // Not the next connection's.
          if (live.current) controller.reload();
        } else if ('needs' in result) {
          setConfirm({ needs: result.needs, host, retry: (given) => change(panel, run, host, given) });
        } else {
          setFailure({ panel, message: ('message' in result && result.message) || failed });
        }
        if (result.status) return () => result.status;
      } catch {
        // telemetry-exempt: shown to the user, without what was typed.
        setFailure({ panel, message: failed });
      }
    }, failed);
  };
  const confirmed = (ack: TelemetryAcknowledgements) => {
    setConfirm(null);
    confirm?.retry({ ...(ack.host ? { host: ack.host } : {}), ...(ack.weakStorage === true ? { weakStorage: true } : {}) });
  };
  const saveAzure = () => change('azure',
    (...ack) => window.clubhouse.annexClient.appSaveTelemetryAzure(fingerprint, connectionString, ...ack), extractAzureConnectionStringHost(connectionString));
  const saveOtlp = () => change('otlp',
    (...ack) => window.clubhouse.annexClient.appSaveTelemetryOtlp(fingerprint, { endpoint, headers }, ...ack), extractOtlpEndpointHost(endpoint));
  const clear = (panel: TelemetryPanel) => change(panel, () => (panel === 'azure'
    ? window.clubhouse.annexClient.appClearTelemetryAzure(fingerprint)
    : window.clubhouse.annexClient.appClearTelemetryOtlp(fingerprint)));
  const setHeader = (index: number, part: Partial<{ name: string; value: string }>) => setHeaders(headers.map((h, i) => (i === index ? { ...h, ...part } : h)));

  const backfillApi: TelemetryBackfillApi = {
    backfillOffer: (dest) => window.clubhouse.annexClient.appGetTelemetryBackfillOffer(fingerprint, dest as TelemetryDestinationKind),
    backfillStatus: (dest) => window.clubhouse.annexClient.appGetTelemetryBackfillStatus(fingerprint, dest as TelemetryDestinationKind),
    backfillStart: (dest, range) => window.clubhouse.annexClient.appStartTelemetryBackfill(fingerprint, dest as TelemetryDestinationKind, range),
    backfillCancel: (dest) => window.clubhouse.annexClient.appCancelTelemetryBackfill(fingerprint, dest as TelemetryDestinationKind),
    backfillDismiss: (dest) => window.clubhouse.annexClient.appDismissTelemetryBackfill(fingerprint, dest as TelemetryDestinationKind),
  };

  /** One destination: its switch, old data to send, and what is saved or the form to save it. */
  const destination = (panel: TelemetryPanel, form: ReactNode) => {
    const key = `telemetry.${panel}.enabled` as const;
    const known = status?.destinations.find((d) => d.id === panel);
    const on = known?.enabled === true || controller.settings?.catalog.find((r) => r.key === key)?.effective === true;
    return (
      <>
        <CatalogFields page={page} controller={controller} keys={[key]} />
        {status && (
          <div className="mb-4 space-y-2" data-testid={`remote-telemetry-${panel}-controls`}>
            <TelemetryBackfillOffer
              destinationId={panel}
              label={known?.label ?? TELEMETRY_PANELS[panel].label}
              on={on}
              backfillApi={backfillApi}
              computerName={hostName}
              scopeKey={`${fingerprint}:${generation}`}
            />
            {panel === 'azure' && (
              <label className="block text-xs text-ctp-overlay1" htmlFor="remote-telemetry-azure-cs">
                Azure connection string
              </label>
            )}
            {status[panel].configured && !replacing[panel] ? (
              <div className="flex items-center gap-3">
                <span className="text-xs text-ctp-subtext1" data-testid={`remote-telemetry-${panel}-saved`}>
                  {TELEMETRY_PANELS[panel].saved}
                </span>
                <Button kind="ghost" disabled={locked} onClick={() => { setFailure(null); setReplacing({ ...replacing, [panel]: true }); }}>
                  Replace
                </Button>
                <Button kind="ghost" disabled={locked} onClick={() => clear(panel)}>
                  Clear
                </Button>
              </div>
            ) : form}
            {failure?.panel === panel && (
              <p className={settingsError} role="alert" data-testid={`remote-telemetry-${panel}-error`}>{failure.message}</p>
            )}
          </div>
        )}
      </>
    );
  };
  const cancel = (panel: TelemetryPanel) => replacing[panel] && (
    <Button kind="ghost" disabled={telemetry.saving} onClick={() => { stopEditing(panel); setFailure(null); }}>
      Cancel
    </Button>
  );
  const secret = { type: 'password', autoComplete: 'off', spellCheck: false, className: `${settingsInput} w-full`, disabled: locked };

  return (
    <>
      <SettingsSection title="Telemetry export">
        {status?.secureStorage === 'unavailable' && (
          <p className="text-xs text-ctp-warning mb-2" data-testid="remote-telemetry-storage-unavailable">
            Secure storage is not available on {hostName}, so a connection string or header values can&apos;t be saved.
          </p>
        )}

        {destination('azure', (
          <div className="flex gap-2">
            <input
              {...secret}
              id="remote-telemetry-azure-cs"
              aria-label="Azure connection string"
              placeholder="InstrumentationKey=…;IngestionEndpoint=https://…"
              value={connectionString}
              onChange={(e) => setConnectionString(e.target.value)}
            />
            <Button kind="ghost" disabled={locked || !connectionString.trim()} onClick={saveAzure}>
              Save
            </Button>
            {cancel('azure')}
          </div>
        ))}

        {destination('otlp', (
          <div className="space-y-2">
            <div>
              <label className="block text-xs text-ctp-overlay1 mb-1" htmlFor="remote-telemetry-otlp-endpoint">
                OTLP endpoint
              </label>
              <input
                {...secret}
                id="remote-telemetry-otlp-endpoint"
                aria-label="OTLP endpoint"
                placeholder="https://…"
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
              />
              <p className="text-xs text-ctp-overlay1 mt-1">
                HTTPS is required, except for a collector on {hostName}. Stored endpoints and headers are never re-displayed.
              </p>
            </div>
            <div>
              <div className="text-xs text-ctp-overlay1 mb-1">Headers</div>
              <div className="space-y-2">
                {headers.map((h, i) => (
                  <div key={i} className="flex gap-2">
                    <input
                      aria-label={`OTLP header ${i + 1} name`}
                      className={secret.className}
                      placeholder="x-api-key"
                      spellCheck={false}
                      value={h.name}
                      disabled={locked}
                      onChange={(e) => setHeader(i, { name: e.target.value })}
                    />
                    <input
                      {...secret}
                      aria-label={`OTLP header ${i + 1} value`}
                      placeholder="value"
                      value={h.value}
                      onChange={(e) => setHeader(i, { value: e.target.value })}
                    />
                    <Button
                      kind="ghost"
                      aria-label={`Remove OTLP header ${i + 1}`}
                      disabled={telemetry.saving}
                      onClick={() => setHeaders(headers.filter((_, j) => j !== i))}
                    >
                      Remove
                    </Button>
                  </div>
                ))}
              </div>
              {headers.length < MAX_OTLP_HEADERS && (
                <Button kind="ghost" disabled={locked} onClick={() => setHeaders([...headers, { name: '', value: '' }])}>
                  Add header
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button kind="ghost" disabled={locked || !endpoint.trim()} onClick={saveOtlp}>
                Save OTLP
              </Button>
              {cancel('otlp')}
            </div>
          </div>
        ))}

        <CatalogFields page={page} controller={controller} keys={['telemetry.framebriar.enabled']} />
      </SettingsSection>

      <TelemetryConfirmDialog
        confirm={confirm && { ...confirm, hosts: confirm.host ? [confirm.host] : undefined }}
        computerName={hostName}
        busy={telemetry.saving}
        onCancel={() => setConfirm(null)}
        onConfirm={confirmed}
      />
    </>
  );
}

export function RemoteLoggingSettingsView(page: RemotePageProps) {
  const { fingerprint, hostName, connected, generation } = page;
  const controller = useHostSettings(page);
  const logging = useRemoteRead(page, async () => {
    const [saved, known] = await Promise.all([
      window.clubhouse.annexClient.appGetLoggingSettings(fingerprint),
      window.clubhouse.annexClient.appGetLoggingNamespaces(fingerprint),
    ]);
    return { ...saved, known: Array.isArray(known?.namespaces) ? known.namespaces : [] };
  }, `Could not read logging settings on ${hostName}.`);
  // Without an answer there is nothing to show but the switches, so a failed read leaves nothing.
  const telemetry = useRemoteRead<RemoteTelemetryStatus | null>(page,
    () => window.clubhouse.annexClient.appGetTelemetryStatus(fingerprint).catch((): RemoteTelemetryStatus | null => null), '');

  // Turning a destination on or off in the catalog changes the status too.
  const settingsRevision = controller.settings?.revision;
  useEffect(() => {
    if (settingsRevision) void telemetry.reload();
  }, [settingsRevision]);

  const apply = (patch: Omit<RemoteLoggingSettingsPatch, 'expectedRevision'>) => {
    void logging.save(async (now) => {
      const saved = await window.clubhouse.annexClient.appSaveLoggingSettings(fingerprint, { expectedRevision: now.revision, ...patch });
      return ({ known }) => ({ ...saved, known });
    }, `Could not save logging settings on ${hostName}. Refresh and try again.`);
  };
  const settings = logging.value?.settings;
  const locked = !connected || logging.saving;

  return (
    <CatalogPage
      page={page}
      controller={controller}
      reads={[logging, telemetry]}
      title="Logging"
      description="Telemetry export switches, destination credentials, backfill, and local logging settings."
      testId="remote-logging-settings"
    >
      {/* What was typed belongs to the connection it was typed for. */}
      <RemoteTelemetryExport key={`${fingerprint}:${generation}:${connected}`} page={page} controller={controller} telemetry={telemetry} />

      <SettingsSection title="Local logging">
        {!connected && <Status>Reconnect to {hostName} to read or change its logging settings.</Status>}
        {logging.loading && !settings && <Status>Reading logging settings from {hostName}…</Status>}
        {logging.error && <p role="alert" className={settingsError}>{logging.error}</p>}

        {settings && (
          <>
            <SettingsField
              label="Record locally"
              help={`Write the diagnostic log and local telemetry to the log folder on ${hostName}.`}
            >
              <Toggle aria-label="Record locally" checked={settings.enabled} disabled={locked} onChange={(enabled) => apply({ enabled })} />
            </SettingsField>

            <SettingsField label="Retention" help={describeLogRetention(settings.retention)}>
              <select
                aria-label="Retention"
                value={settings.retention}
                disabled={locked || !settings.enabled}
                onChange={(e) => apply({ retention: e.target.value as LogRetention })}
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
                value={settings.minLogLevel}
                disabled={locked || !settings.enabled}
                onChange={(e) => apply({ minLogLevel: e.target.value as LogLevel })}
                className={`${settingsInput} font-mono cursor-pointer`}
              >
                {VALID_LOG_LEVELS.map((level) => (
                  <option key={level} value={level}>{level}</option>
                ))}
              </select>
            </SettingsField>

            {logging.value!.known.length > 0 && (
              <SettingsSection title="Namespaces" meta="Turn one off to stop writing its diagnostic lines.">
                {logging.value!.known.map((ns) => (
                  <SettingsField key={ns} label={<span className="font-mono text-xs text-ctp-subtext1">{ns}</span>}>
                    <Toggle
                      aria-label={ns}
                      checked={settings.namespaces[ns] !== false}
                      disabled={locked || !settings.enabled}
                      onChange={(v) => apply({ namespaces: { [ns]: v } })}
                    />
                  </SettingsField>
                ))}
              </SettingsSection>
            )}
          </>
        )}

        <SettingsField label="Log folder" help={remoteControlReason('app.logging.log-folder', hostName)} disabled />
      </SettingsSection>
    </CatalogPage>
  );
}

export function RemoteExperimentalSettingsView(page: RemotePageProps) {
  const controller = useHostSettings(page);

  return (
    <CatalogPage
      page={page}
      controller={controller}
      title="Experimental"
      description="Preview features on this computer. Restart Clubhouse on that computer after changing flags."
      testId="remote-experimental-settings"
    >
      <div className="mt-[22px]">
        <CatalogFields page={page} controller={controller} keys={['experimental.dispatcherDebug', 'experimental.voiceGroupCalls', 'app.restart']} />
      </div>
    </CatalogPage>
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
      <UsagePlanLimits remote quotas={quotas} refreshing={loading} missed={missed} />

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

/** Its message belongs to the connection it came over, so it starts anew with the next one. */
export function RemoteFeedbackSettingsView(page: RemotePageProps) {
  return <RemoteFeedbackSettings key={`${page.fingerprint}:${page.generation}:${page.connected}`} {...page} />;
}

function RemoteFeedbackSettings(page: RemotePageProps) {
  const { fingerprint, hostName, connected } = page;
  const feedback = useRemoteRead<FeedbackStatus>(page,
    () => window.clubhouse.annexClient.appGetFeedbackStatus(fingerprint), `Could not read feedback status from ${hostName}.`);
  const { value: status, error, loading, saving } = feedback;
  const [message, setMessage] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const change = (run: () => Promise<{ status: FeedbackStatus; message: string }>, failed: string) => {
    if (!connected || saving) return;
    setMessage(null);
    void feedback.save(async () => {
      try {
        const result = await run();
        setMessage(result.message);
        return () => result.status;
      } catch {
        // telemetry-exempt: shown to the user, without echoing the invitation.
        setMessage(failed);
      }
    }, failed);
  };

  const connect = (e: React.FormEvent) => {
    e.preventDefault();
    const input = inputRef.current;
    const invitation = input?.value.trim() ?? '';
    // Clear the field at once: the invitation is single-use and never kept in the UI.
    if (input) input.value = '';
    if (!invitation) return;
    change(async () => {
      const result = await window.clubhouse.annexClient.appConnectFeedback(fingerprint, invitation);
      return { status: result.status, message: result.connected ? `Connected on ${hostName}.` : connectFailedMessage(result.status.notice) };
    }, `Couldn't connect on ${hostName}.`);
  };

  const disconnect = () => change(async () => {
    const result = await window.clubhouse.annexClient.appDisconnectFeedback(fingerprint);
    return {
      status: result.status,
      message: !result.forgotten ? `Couldn't disconnect on ${hostName}. The saved access couldn't be removed from secure storage.`
        : result.revoked === false ? `Disconnected on ${hostName}. The server couldn't be told; the access will lapse on its own.`
          : `Disconnected on ${hostName}.`,
    };
  }, `Couldn't disconnect on ${hostName}.`);

  const locked = !connected || saving;
  const storageUnavailable = status ? !status.storage.available : false;
  const noticeText = status?.notice ? FEEDBACK_NOTICE_TEXT[status.notice] : null;
  const waiting = status ? status.outbox.pending - status.outbox.heldForEnrollment : 0;
  const needsSend = status ? savedReportsNeedSend(status.notice) : false;
  const rejected = status?.notice === 'enrollment-response-rejected';
  const expires = formatDate(status?.expiresAt ?? null);
  const disconnectButton = <Button onClick={disconnect} disabled={locked} kind="ghost">Disconnect</Button>;

  return (
    <SettingsPage
      title="Feedback"
      description={`Connect feedback, view status and manage held reports on ${hostName}. Screenshot capture stays on the computer where the window is shown.`}
      testId="remote-feedback-settings"
      actions={
        <Button kind="ghost" disabled={locked || loading} onClick={() => void feedback.reload()}>
          Refresh
        </Button>
      }
    >
      {!connected && <p role="status" className={`${settingsHelp} mt-3`}>Reconnect to {hostName} to view its feedback status.</p>}
      {loading && !status && <p role="status" className={`${settingsHelp} mt-3`}>Reading feedback status from {hostName}…</p>}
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
                {disconnectButton}
              </SettingsField>
            ) : (
              <form onSubmit={connect} data-testid="remote-feedback-connect-form">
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
                    disabled={locked || storageUnavailable}
                    placeholder="Paste the invitation you were sent"
                    className={`${settingsInput} w-[240px]`}
                  />
                  <Button
                    type="submit"
                    disabled={locked || storageUnavailable}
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
                {disconnectButton}
              </SettingsField>
            )}
          </SettingsSection>

          {message && message !== noticeText && (
            <p className="text-xs text-ctp-subtext1 mt-2" role="status" data-testid="remote-feedback-message">{message}</p>
          )}

          <FeedbackHeldReports
            status={status}
            onStatus={feedback.set}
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
