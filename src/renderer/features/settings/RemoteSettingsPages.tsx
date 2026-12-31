import { useEffect, useState } from 'react';
import { VALID_LOG_LEVELS, VALID_LOG_RETENTIONS, type RemoteLoggingSettingsPatch } from '../../../shared/remote-app-parity';
import type { RemoteTelemetryStatus } from '../../../shared/remote-telemetry-parity';
import type { LogLevel, LogRetention } from '../../../shared/types';
import { getThemePair, originalThemePair, THEME_PAIRS, themePairStandIn, type ThemeAppearance } from '../../../shared/theme-pairs';
import type { RemoteThemeChange, RemoteThemeResponse } from '../../../shared/remote-app-parity';
import { resolveThemeReplacement } from '../../../shared/theme-replacements';
import { getTheme } from '../../themes';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useUIStore } from '../../stores/uiStore';
import { useRemoteRead } from '../../hooks/useRemoteRead';
import { useRemoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { RemoteHelperRequests } from '../annex/RemoteHelperRequests';
import { FolderSettingsPanel } from './RemoteFolderSettings';
import { SelectedAvailability } from './RemoteHostAvailabilityPanel';
import { SelectedStartup } from './RemoteStartupStatusPanel';
import { RemoteNotificationSettings } from './RemoteNotificationSettings';
import { RemoteHelpersSettingsView } from './RemoteHelpersSettingsView';
import { Recovery } from './RemotePairingRecoveryPanel';
import { RemotePluginMarketplaceDialog } from './RemotePluginMarketplaceDialog';
import { describeRetention, RETENTION_LABELS } from './LoggingSettingsView';
import { SettingsBlock, SettingsField, SettingsPage, SettingsSection, SettingsSelectField, SettingsToggleField, settingsError, settingsPageWidth } from './SettingsLayout';
import { remoteControlReason, remoteSurfaceReason } from './remoteCapabilityReasons';
import { CatalogFields, CatalogPage, type RemotePageProps, Status, useHostSettings } from './remotePageParts';
import { RemoteTelemetryExport } from './RemoteTelemetryExport';

export { RemoteOrchestratorSettingsView } from './RemoteOrchestratorSettingsView';
export { RemoteManagedPartLibraryView, RemoteTemplatesSettingsView } from './RemoteManagedLibraryPages';
export { RemoteEditorSettingsView, RemoteKeyboardShortcutsSettingsView } from './RemoteOtherAppPreferences';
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
          <span className={textRole.caption}>{hostName}</span>
        </SettingsField>
        <SettingsField label="Connection">
          <span className={textRole.caption}>{connected ? 'Connected' : 'Offline'}</span>
        </SettingsField>
        {controller.settings && (
          <SettingsField label="Safe mode">
            <span className={textRole.caption}>{controller.settings.startup.safeMode ? 'Active' : 'Off'}</span>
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

/** A host on an older version lists a pack theme beside its built-in: show the built-in only (#2755). */
function remoteTheme({ settings, availableThemes }: RemoteThemeResponse) {
  const listed = new Set(availableThemes.map((t) => t.id));
  const shownAs = (id: string) => (listed.has(resolveThemeReplacement(id)) ? resolveThemeReplacement(id) : id);
  return { selected: shownAs(settings.themeId), themes: availableThemes.filter((t) => shownAs(t.id) === t.id) };
}

export function RemoteDisplaySettingsView(page: RemotePageProps) {
  const { fingerprint, hostName, connected } = page;
  const controller = useHostSettings(page);
  const theme = useRemoteRead(page, () => window.clubhouse.annexClient.appGetTheme(fingerprint), `Could not read theme settings on ${hostName}.`);
  const saveTheme = (change: RemoteThemeChange) => theme.save(
    async (now) => {
      const saved = await window.clubhouse.annexClient.appSaveTheme(fingerprint, { expectedRevision: now.revision, ...change });
      return () => saved;
    },
    `Could not save theme on ${hostName}. Refresh and try again.`,
  );

  const paired = theme.value?.paired;
  const current = theme.value && remoteTheme(theme.value);
  const currentPair = paired?.pairId ? getThemePair(paired.pairId) : undefined;
  const choices = [
    ...(paired ? THEME_PAIRS.map((pair) => {
      const borrowed = themePairStandIn(pair);
      const standIn = borrowed && getTheme(borrowed.id);
      const detail = borrowed && standIn ? ` (${borrowed.side === 'light' ? 'Light' : 'Dark'} stand-in: ${standIn.name})` : '';
      return { value: `pair:${pair.id}`, label: `${pair.group} · ${pair.name}${detail}`, change: { pairId: pair.id } };
    }) : []),
    ...(current?.themes ?? []).filter((item) => !paired || !originalThemePair(item.id) || (!currentPair && item.id === current?.selected)).map((item) => ({
      value: item.id, label: `${item.name}${item.source === 'plugin' ? ' (plugin)' : ''}`, change: { themeId: item.id },
    })),
  ];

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
        {current && (
          <SettingsSelectField label="Theme" help={`Color theme on ${hostName}.`}
            value={currentPair ? `pair:${currentPair.id}` : current.selected}
            disabled={!connected || theme.saving}
            onChange={(value) => {
              const choice = choices.find((item) => item.value === value);
              if (choice) void saveTheme(choice.change);
            }}
            className="cursor-pointer"
            options={choices}
          />
        )}
        {paired && <SettingsSelectField label="Appearance" help={`Light or dark appearance on ${hostName}.`}
          value={paired.appearance}
          disabled={!connected || theme.saving}
          onChange={(value) => void saveTheme({ appearance: value as ThemeAppearance })}
          options={[
            { value: 'light', label: 'Light' },
            { value: 'dark', label: 'Dark' },
            { value: 'system', label: 'Match my computer' },
          ]}
        />}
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
            <span className={`${textRole.caption} font-mono`}>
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
    <div className="@container h-full overflow-y-auto bg-ctp-base" data-testid="remote-helpers-page">
      <RemoteHelpersSettingsView key={fingerprint} host={fingerprint} label={hostName} onDirty={() => {}} />
      <div className={`${settingsPageWidth} pb-20 -mt-12`}>
        <RemoteHelperRequests satelliteId={satelliteId} />
      </div>
    </div>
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
                  <SettingsToggleField key={ns} label={<span className={`font-mono ${textRole.caption}`}>{ns}</span>}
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
