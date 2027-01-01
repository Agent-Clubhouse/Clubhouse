import { usePreviewEligibility } from './usePreviewEligibility';
import { ProjectSettings } from './ProjectSettings';
import { NotificationSettingsView } from './NotificationSettingsView';
import { DisplaySettingsView } from './DisplaySettingsView';
import { OrchestratorSettingsView } from './OrchestratorSettingsView';
import { PluginDetailSettings } from './PluginDetailSettings';
import { PluginListSettings } from './PluginListSettings';
import { AboutSettingsView } from './AboutSettingsView';
import { LoggingSettingsView } from './LoggingSettingsView';
import { UpdateSettingsView } from './UpdateSettingsView';
import { AnnexNetworkSettingsView } from './AnnexNetworkSettingsView';
import { WhatsNewSettingsView } from './WhatsNewSettingsView';
import { KeyboardShortcutsSettingsView } from './KeyboardShortcutsSettingsView';
import { EditorSettingsView } from './EditorSettingsView';
import { ArtifactStorageSettingsView } from './ArtifactStorageSection';
import { ExperimentalSettingsView } from './ExperimentalSettingsView';
import { SettingsPage as SettingsPageLayout, settingsHelp } from './SettingsLayout';
import { HelpersSettingsView } from './HelpersSettingsView';
import { SmartSelectionSettingsView } from './SmartSelectionSettingsView';
import { UsageSettingsView } from './UsageSettingsView';
import { ActionsSettingsView } from '../actions/ActionsSettingsView';
import { DispatcherSettingsView } from './DispatcherSettingsView';
import { PartLibraryView } from '../managed/PartLibraryView';
import { TemplatesSettingsView } from '../managed/TemplatesSettingsView';
import { SwitchAgentsSettingsView } from '../managed/SwitchAgentsSettingsView';
import { FeedbackSettingsView } from './FeedbackSettingsView';
import { GroupProjectsSettingsView } from './GroupProjectsSettingsView';
import { RepositoryImportsSettingsView } from './RepositoryImportsSettingsView';
import { RemoteDispatcherSettingsView } from './RemoteDispatcherSettingsView';
import { RemoteSmartRoutingSettingsView } from './RemoteSmartRoutingSettingsView';
import { RemoteUpdatesSettingsView } from './RemoteUpdatesSettingsView';
import { RemoteProjectSettingsView } from './RemoteProjectSettingsView';
import {
  RemoteAboutSettingsView,
  RemoteAnnexSettingsView,
  RemoteDisplaySettingsView,
  RemoteEditorSettingsView,
  RemoteExperimentalSettingsView,
  RemoteFeedbackSettingsView,
  RemoteHelpersPage,
  RemoteKeyboardShortcutsSettingsView,
  RemoteLoggingSettingsView,
  RemoteManagedPartLibraryView,
  RemoteNotificationsSettingsView,
  RemoteOrchestratorSettingsView,
  RemotePluginsSettingsView,
  RemoteReadOnlySettingsPage,
  RemoteTemplatesSettingsView,
  RemoteUsageSettingsView,
  useRemotePageProps,
} from './RemoteSettingsPages';
import { remoteControlReason, remoteSurfaceReason } from './remoteCapabilityReasons';
import type { SettingsSubPage } from '../../../shared/types';

function RemoteSettingsContent({
  satelliteId,
  hostName,
  settingsContext,
  settingsSubPage,
}: {
  satelliteId: string;
  hostName: string;
  settingsContext: 'app' | string;
  settingsSubPage: SettingsSubPage;
}) {
  const props = useRemotePageProps(satelliteId, hostName);
  const key = `${props.satelliteId}:${props.fingerprint}`;

  if (settingsContext !== 'app') {
    return (
      <RemoteProjectSettingsView
        key={`${key}:${settingsContext}`}
        projectId={settingsContext}
        subPage={settingsSubPage}
        hostName={props.hostName}
        connected={props.connected}
      />
    );
  }

  if (settingsSubPage === 'dispatcher') return <RemoteDispatcherSettingsView key={key} satelliteId={props.satelliteId} hostName={props.hostName} />;
  if (settingsSubPage === 'smart-selection') return <RemoteSmartRoutingSettingsView key={key} satelliteId={props.satelliteId} hostName={props.hostName} />;
  if (settingsSubPage === 'updates') return <RemoteUpdatesSettingsView key={key} satelliteId={props.satelliteId} fingerprint={props.fingerprint} hostName={props.hostName} />;
  if (settingsSubPage === 'helpers' || settingsSubPage === 'managed-orchestration') return <RemoteHelpersPage key={key} {...props} />;
  if (settingsSubPage === 'actions') return <ActionsSettingsView key={key} remoteHost={{ host: props.fingerprint, label: props.hostName }} />;
  if (settingsSubPage === 'orchestrators') return <RemoteOrchestratorSettingsView key={key} {...props} />;
  if (settingsSubPage === 'display') return <RemoteDisplaySettingsView key={key} {...props} />;
  if (settingsSubPage === 'annex' || settingsSubPage === 'annex-control') return <RemoteAnnexSettingsView key={key} {...props} />;
  if (settingsSubPage === 'repository-imports') return <RepositoryImportsSettingsView key={key} />;
  if (settingsSubPage === 'managed-templates') return <RemoteTemplatesSettingsView key={key} {...props} />;
  if (settingsSubPage === 'managed-blocks') return <RemoteManagedPartLibraryView key={`${key}:block`} kind="block" {...props} />;
  if (settingsSubPage === 'managed-skills') return <RemoteManagedPartLibraryView key={`${key}:skill`} kind="skill" {...props} />;
  if (settingsSubPage === 'managed-mcp') return <RemoteManagedPartLibraryView key={`${key}:mcp`} kind="mcp" {...props} />;
  if (settingsSubPage === 'managed-switch') {
    return (
      <RemoteReadOnlySettingsPage
        title="Move to managed"
        description="Switch durable agents between Clubhouse-managed and plain."
        fieldLabel="Move to managed"
        reason={remoteControlReason('app.managed-switch.select', props.hostName)}
        testId="remote-managed-switch-settings"
      />
    );
  }
  if (settingsSubPage === 'usage') return <RemoteUsageSettingsView key={key} {...props} />;
  if (settingsSubPage === 'group-projects') {
    return (
      <RemoteReadOnlySettingsPage
        key={`${key}:group-projects`}
        title="Group Projects"
        description="Manage Group Projects and their members."
        fieldLabel="Group Projects"
        reason={remoteSurfaceReason('app.group-projects', props.hostName)}
        testId="remote-group-projects-settings"
      />
    );
  }
  if (settingsSubPage === 'editor') return <RemoteEditorSettingsView key={key} {...props} />;
  if (settingsSubPage === 'keyboard-shortcuts') return <RemoteKeyboardShortcutsSettingsView key={key} {...props} />;
  if (settingsSubPage === 'artifact-storage') {
    return (
      <RemoteReadOnlySettingsPage
        title="Artifact storage"
        description="What artifacts have saved."
        fieldLabel="Artifact storage"
        reason={remoteControlReason('app.artifact-storage.retention', props.hostName)}
        testId="remote-artifact-storage-settings"
      />
    );
  }
  if (settingsSubPage === 'notifications') return <RemoteNotificationsSettingsView key={key} {...props} />;
  if (settingsSubPage === 'plugins' || settingsSubPage === 'plugin-detail') return <RemotePluginsSettingsView key={key} {...props} />;
  if (settingsSubPage === 'logging') return <RemoteLoggingSettingsView key={key} {...props} />;
  if (settingsSubPage === 'experimental') return <RemoteExperimentalSettingsView key={key} {...props} />;
  if (settingsSubPage === 'feedback') return <RemoteFeedbackSettingsView key={key} {...props} />;
  if (settingsSubPage === 'whats-new') {
    return (
      <RemoteReadOnlySettingsPage
        title="What's new"
        description="Release notes and welcome tour."
        fieldLabel="Version history and tour"
        reason={remoteControlReason('app.whats-new.version-history', props.hostName)}
        testId="remote-whats-new-settings"
      />
    );
  }
  return <RemoteAboutSettingsView key={key} {...props} />;
}

export interface SettingsPageProps {
  /** 'app', or the id of the project whose settings are open. */
  settingsContext: 'app' | string;
  settingsSubPage: SettingsSubPage;
  /** The paired computer whose settings are shown, or null for this one. */
  hostId: string | null;
  hostName: string;
  /** The settings shell already has a computer picker, so a page hides its own. */
  hideNestedHostSelect: boolean;
}

function HostExperimentalSettings() {
  const eligible = usePreviewEligibility();
  if (eligible) return <ExperimentalSettingsView />;
  return (
    <SettingsPageLayout title="Experimental">
      <p className={settingsHelp} role="status">
        {eligible === undefined ? 'Checking Preview availability…' : 'Experimental settings require Preview on this computer.'}
      </p>
    </SettingsPageLayout>
  );
}

/** The open Settings page. Loaded the first time Settings opens (#4515). */
export function SettingsPage({ settingsContext, settingsSubPage, hostId, hostName, hideNestedHostSelect }: SettingsPageProps) {
  if (hostId) {
    return <RemoteSettingsContent satelliteId={hostId} hostName={hostName} settingsContext={settingsContext} settingsSubPage={settingsSubPage} />;
  }
  const projectId = settingsContext !== 'app' ? settingsContext : undefined;
  if (settingsSubPage === 'orchestrators') return <OrchestratorSettingsView projectId={projectId} />;
  if (settingsSubPage === 'notifications') return <NotificationSettingsView />;
  if (settingsSubPage === 'logging') return <LoggingSettingsView />;
  if (settingsSubPage === 'display') return <DisplaySettingsView />;
  if (settingsSubPage === 'editor') return <EditorSettingsView />;
  if (settingsSubPage === 'artifact-storage') return <ArtifactStorageSettingsView />;
  if (settingsSubPage === 'plugin-detail') return <PluginDetailSettings />;
  if (settingsSubPage === 'plugins') return <PluginListSettings />;
  // One page for the whole network (#3067); the old Annex control id still opens it.
  if (settingsSubPage === 'annex' || settingsSubPage === 'annex-control') return <AnnexNetworkSettingsView />;
  if (settingsSubPage === 'repository-imports') return <RepositoryImportsSettingsView />;
  if (settingsSubPage === 'updates') return <UpdateSettingsView />;
  if (settingsSubPage === 'whats-new') return <WhatsNewSettingsView />;
  if (settingsSubPage === 'keyboard-shortcuts') return <KeyboardShortcutsSettingsView />;
  if (settingsSubPage === 'experimental') return <HostExperimentalSettings />;
  // Orchestration was folded into Helpers (#3926); the old page id still opens it.
  if (settingsSubPage === 'helpers' || settingsSubPage === 'managed-orchestration') return <HelpersSettingsView hideComputerSelect={hideNestedHostSelect} />;
  if (settingsSubPage === 'smart-selection') return <SmartSelectionSettingsView />;
  if (settingsSubPage === 'usage') return <UsageSettingsView />;
  if (settingsSubPage === 'dispatcher') return <DispatcherSettingsView />;
  if (settingsSubPage === 'actions') return <ActionsSettingsView hideComputerSelect={hideNestedHostSelect} />;
  if (settingsSubPage === 'group-projects') return <GroupProjectsSettingsView />;
  if (settingsSubPage === 'managed-blocks') return <PartLibraryView key="block" kind="block" />;
  if (settingsSubPage === 'managed-skills') return <PartLibraryView key="skill" kind="skill" />;
  if (settingsSubPage === 'managed-mcp') return <PartLibraryView key="mcp" kind="mcp" />;
  if (settingsSubPage === 'managed-templates') return <TemplatesSettingsView />;
  if (settingsSubPage === 'managed-switch') return <SwitchAgentsSettingsView />;
  if (settingsSubPage === 'feedback') return <FeedbackSettingsView />;
  if (settingsSubPage === 'about') return <AboutSettingsView />;
  return <ProjectSettings projectId={projectId} />;
}
