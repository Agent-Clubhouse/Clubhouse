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
  type RemoteLoggingSettingsPatch,
  type RemoteLoggingSettingsResponse,
} from '../../../shared/remote-app-parity';
import { LOG_RETENTION_TIERS, type LogLevel, type LogRetention } from '../../../shared/types';
import { USAGE_SUMMARY_DAYS, type UsageSummary, type UsageSummaryDays } from '../../../shared/usage-summary';
import { useAnnexClientStore } from '../../stores/annexClientStore';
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

  return (
    <SettingsPage
      title="Agents & CLIs"
      description="Chat view, per-CLI defaults and read-only app agent preferences."
      actions={<Button kind="ghost" disabled={!connected || controller.busy} onClick={controller.reload}>Refresh</Button>}
      testId="remote-orchestrators-settings"
    >
      <RemoteAppSettingsStatus hostName={hostName} connected={connected} controller={controller} />

      <SettingsSection title="Chat and view defaults">
        <RemoteCatalogField settingKey="experimental.chat" labelOverride="Chat view" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="experimental.richChatContent" labelOverride="Rich chat content" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="chatRuntime.claude-code" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="chatRuntime.codex-cli" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="chatRuntime.copilot-cli" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="chatRuntime.antigravity-cli" hostName={hostName} controller={controller} connected={connected} />
      </SettingsSection>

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
        <SettingsField label="Default access" help={remoteControlReason('app.orchestrators.default-access', hostName)} disabled />
        <SettingsField label="Source control provider" help={remoteControlReason('app.orchestrators.source-control-provider', hostName)} disabled />
        <SettingsField label="Sleep idle chat agents after" help={remoteControlReason('app.orchestrators.chat-idle-timeout', hostName)} disabled />
      </SettingsSection>
    </SettingsPage>
  );
}

export function RemoteDisplaySettingsView({ fingerprint, hostName, connected, generation }: RemotePageProps) {
  const controller = useRemoteAppSettings(fingerprint, hostName, connected, generation);

  return (
    <SettingsPage
      title="Display & UI"
      description="Layout and theme rendering preferences."
      actions={<Button kind="ghost" disabled={!connected || controller.busy} onClick={controller.reload}>Refresh</Button>}
      testId="remote-display-settings"
    >
      <RemoteAppSettingsStatus hostName={hostName} connected={connected} controller={controller} />

      <div className="mt-[22px]">
        <RemoteCatalogField settingKey="experimental.newChrome" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="experimental.themeGradients" labelOverride="Theme gradients & fonts" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="app.restart" hostName={hostName} controller={controller} connected={connected} />
      </div>

      <SettingsSection title="Local only settings">
        <SettingsField label="Theme" help={remoteControlReason('app.display.theme', hostName)} disabled />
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

export function RemoteNotificationsSettingsView({ fingerprint, hostName, connected }: RemotePageProps) {
  const lifetime = useRemoteHumanLifetime(fingerprint);
  return (
    <SettingsPage
      title="Notifications & alerts"
      description="Read-only notification preferences and sound pack import."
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

export function RemoteLoggingSettingsView({ fingerprint, hostName, connected, generation }: RemotePageProps) {
  const controller = useRemoteAppSettings(fingerprint, hostName, connected, generation);
  const [loggingData, setLoggingData] = useState<RemoteLoggingSettingsResponse | null>(null);
  const [namespaces, setNamespaces] = useState<string[]>([]);
  const [loadingLogging, setLoadingLogging] = useState(false);
  const [savingLogging, setSavingLogging] = useState(false);
  const [loggingError, setLoggingError] = useState<string | null>(null);
  const loggingAttemptRef = useRef(0);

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

  useEffect(() => {
    loggingAttemptRef.current++;
    setLoggingData(null);
    setNamespaces([]);
    setLoggingError(null);
    if (connected) void loadLogging();
    return () => { loggingAttemptRef.current++; };
  }, [fingerprint, connected, generation, loadLogging]);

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

  const busy = controller.busy || loadingLogging || savingLogging;

  return (
    <SettingsPage
      title="Logging"
      description="Telemetry export switches and local logging settings."
      actions={(
        <Button
          kind="ghost"
          disabled={!connected || busy}
          onClick={() => {
            controller.reload();
            void loadLogging();
          }}
        >
          Refresh
        </Button>
      )}
      testId="remote-logging-settings"
    >
      <RemoteAppSettingsStatus hostName={hostName} connected={connected} controller={controller} />

      <SettingsSection title="Telemetry export">
        <RemoteCatalogField settingKey="telemetry.azure.enabled" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="telemetry.otlp.enabled" hostName={hostName} controller={controller} connected={connected} />
        <RemoteCatalogField settingKey="telemetry.framebriar.enabled" hostName={hostName} controller={controller} connected={connected} />
      </SettingsSection>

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

export function RemoteUsageSettingsView({ fingerprint, hostName, connected, generation }: RemotePageProps) {
  const setSettingsSubPage = useUIStore((s) => s.setSettingsSubPage);
  const [days, setDays] = useState<UsageSummaryDays>(1);
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const usageAttemptRef = useRef(0);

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
    } catch {
      if (attempt !== usageAttemptRef.current) return;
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
                >
                  <span className="text-xs text-ctp-subtext1">
                    {provider.quota && provider.quota.state !== 'unknown' ? `Quota ${provider.quota.state.replace(/_/g, ' ')}` : provider.quotaKind === 'unknown' ? 'Quota unavailable' : 'No quota reading'}
                  </span>
                </SettingsField>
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
