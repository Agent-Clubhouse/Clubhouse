import { useEffect, useState } from 'react';
import {
  isManagedLibraryPage, MANAGED_LIBRARY_LIMITS, type ManagedLibraryKind, type ManagedLibraryPage, type ManagedLibraryQuery,
} from '../../../shared/remote-managed-library';
import { isOtherAppPreferences, type OtherAppPreferences } from '../../../shared/remote-other-app-preferences';
import type { ClipboardPreference } from '../../../shared/remote-clipboard-security-preferences';
import type { EditorTextPreference } from '../../../shared/remote-editor-preferences';
import {
  VALID_LOG_LEVELS, VALID_LOG_RETENTIONS, type RemoteDefaultAccessResponse, type RemoteHeadlessSettingsResponse, type RemoteLoggingSettingsPatch,
  type RemoteOrchestratorSettingsResponse,
} from '../../../shared/remote-app-parity';
import { ACCESS_LEVELS, accessLabel, type AccessLevel } from '../../../shared/agent-access';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import type { RemoteTelemetryStatus } from '../../../shared/remote-telemetry-parity';
import type { LogLevel, LogRetention, SpawnMode } from '../../../shared/types';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useUIStore } from '../../stores/uiStore';
import { answerOf, useRemoteRead } from '../../hooks/useRemoteRead';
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
import { describeRetention, RETENTION_LABELS } from './LoggingSettingsView';
import { SettingsBlock, SettingsField, SettingsPage, SettingsSection, SettingsSelectField, SettingsToggleField, settingsError, settingsHelp } from './SettingsLayout';
import { remoteChannelReason, remoteControlReason, remoteSurfaceReason } from './remoteCapabilityReasons';
import { CatalogFields, CatalogPage, lastAnswer, type RemotePageProps, Status, useHostSettings } from './remotePageParts';
import { RemoteTelemetryExport } from './RemoteTelemetryExport';

export { RemoteUsageSettingsView } from './RemoteUsageSettingsView';
export { RemoteFeedbackSettingsView } from './RemoteFeedbackSettingsView';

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
          <SettingsSelectField label="Default access" help={`Starting access level for new agents created on ${hostName}.`}
            value={access.level}
            disabled={locked}
            onChange={(value) => {
              const level = value as AccessLevel;
              save('default access', async (now) => ({
                access: await window.clubhouse.annexClient.appSetDefaultAccess(fingerprint, { expectedRevision: now.access.revision, level }),
              }));
            }}
            className="cursor-pointer"
            options={ACCESS_LEVELS.map((level) => ({ value: level, label: accessLabel(level) }))}
          />
        )}

        {headless && (
          <SettingsSelectField label="Quick agent mode" help={`Default spawn mode for quick agents on ${hostName}.`}
            value={headless.defaultMode}
            disabled={locked}
            onChange={(value) => {
              const defaultMode = value as SpawnMode;
              save('quick agent mode', async (now) => ({
                headless: await window.clubhouse.annexClient.appSaveHeadlessSettings(fingerprint, { expectedRevision: now.headless.revision, defaultMode }),
              }));
            }}
            className="cursor-pointer"
            options={[
              { value: 'headless', label: 'Headless' },
              { value: 'interactive', label: 'Interactive' },
            ]}
          />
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
          <SettingsSelectField label="Theme" help={`Color theme on ${hostName}.`}
            value={theme.value.settings.themeId}
            disabled={!connected || theme.saving}
            onChange={(value) => void saveTheme(value)}
            className="cursor-pointer"
            options={theme.value.availableThemes.map((t) => ({ value: t.id, label: `${t.name}${t.source === 'plugin' ? ' (plugin)' : ''}` }))}
          />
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
        <SettingsField label="Create or edit" help={remoteChannelReason('managed:update-part', hostName)} disabled />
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
      description="Telemetry export switches, destination credentials, and local logging settings."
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
            <SettingsToggleField
              label="Record locally"
              help={`Write the diagnostic log and local telemetry to the log folder on ${hostName}.`}
              checked={settings.enabled}
              disabled={locked}
              onChange={(enabled) => apply({ enabled })}
            />

            <SettingsSelectField label="Retention" help={describeRetention(settings.retention)}
              value={settings.retention}
              disabled={locked || !settings.enabled}
              onChange={(value) => apply({ retention: value as LogRetention })}
              className="cursor-pointer"
              options={VALID_LOG_RETENTIONS.map((tier) => ({ value: tier, label: RETENTION_LABELS[tier] }))}
            />

            <SettingsSelectField label="Minimum level" help="Diagnostic lines below this level are not written."
              value={settings.minLogLevel}
              disabled={locked || !settings.enabled}
              onChange={(value) => apply({ minLogLevel: value as LogLevel })}
              className="font-mono cursor-pointer"
              options={VALID_LOG_LEVELS.map((level) => ({ value: level, label: level }))}
            />

            {logging.value!.known.length > 0 && (
              <SettingsSection title="Namespaces" meta="Turn one off to stop writing its diagnostic lines.">
                {logging.value!.known.map((ns) => (
                  <SettingsToggleField key={ns} label={<span className="font-mono text-xs text-ctp-subtext1">{ns}</span>}
                    aria-label={ns}
                    checked={settings.namespaces[ns] !== false}
                    disabled={locked || !settings.enabled}
                    onChange={(v) => apply({ namespaces: { [ns]: v } })}
                  />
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
        <CatalogFields page={page} controller={controller} keys={['experimental.dispatcherDebug', 'app.restart']} />
      </div>
    </CatalogPage>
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
