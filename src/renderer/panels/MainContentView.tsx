import { useEffect, useMemo, useRef, useState } from 'react';
import { useUIStore } from '../stores/uiStore';
import { useAgentStore } from '../stores/agentStore';
import { useQuickAgentStore } from '../stores/quickAgentStore';
import { useProjectStore } from '../stores/projectStore';
import { AgentTerminal } from '../features/agents/AgentTerminal';
import { AgentRuntimePane } from '../features/agents/chat/AgentRuntimePane';
import { SleepingAgent } from '../features/agents/SleepingAgent';
import { HeadlessAgentView } from '../features/agents/HeadlessAgentView';
import { AgentSettingsView } from '../features/agents/AgentSettingsView';
import { QuickAgentGhost } from '../features/agents/QuickAgentGhost';
import { HeadlessRunFinished } from '../features/agents/states/HeadlessRunFinished';
import { PoppedOutPlaceholder } from '../features/popout/PoppedOutPlaceholder';
import { usePopouts } from '../hooks/usePopouts';
import { ProjectSettings } from '../features/settings/ProjectSettings';
import { NotificationSettingsView } from '../features/settings/NotificationSettingsView';
import { DisplaySettingsView } from '../features/settings/DisplaySettingsView';
import { OrchestratorSettingsView } from '../features/settings/OrchestratorSettingsView';
import { PluginContentView } from './PluginContentView';
import { PluginDetailSettings } from '../features/settings/PluginDetailSettings';
import { PluginListSettings } from '../features/settings/PluginListSettings';
import { AboutSettingsView } from '../features/settings/AboutSettingsView';
import { LoggingSettingsView } from '../features/settings/LoggingSettingsView';
import { UpdateSettingsView } from '../features/settings/UpdateSettingsView';
import { AnnexNetworkSettingsView } from '../features/settings/AnnexNetworkSettingsView';
import { WhatsNewSettingsView } from '../features/settings/WhatsNewSettingsView';
import { KeyboardShortcutsSettingsView } from '../features/settings/KeyboardShortcutsSettingsView';
import { EditorSettingsView } from '../features/settings/EditorSettingsView';
import { ExperimentalSettingsView } from '../features/settings/ExperimentalSettingsView';
import { GoobersSettingsView } from '../features/settings/GoobersSettingsView';
import { HelpersSettingsView } from '../features/settings/HelpersSettingsView';
import { SmartSelectionSettingsView } from '../features/settings/SmartSelectionSettingsView';
import { UsageSettingsView } from '../features/settings/UsageSettingsView';
import { ActionsSettingsView } from '../features/actions/ActionsSettingsView';
import { DispatcherSettingsView } from '../features/settings/DispatcherSettingsView';
import { PartLibraryView } from '../features/managed/PartLibraryView';
import { TemplatesSettingsView } from '../features/managed/TemplatesSettingsView';
import { OrchestrationSettingsView } from '../features/managed/OrchestrationSettingsView';
import { SwitchAgentsSettingsView } from '../features/managed/SwitchAgentsSettingsView';
import { useRemoteProjectStore, isRemoteProjectId, parseNamespacedId } from '../stores/remoteProjectStore';
import { AnnexDisabledView } from './AnnexDisabledView';
import { SatelliteDisconnectedOverlay } from './SatelliteDisconnectedOverlay';
import { useAnnexClientStore } from '../stores/annexClientStore';
import { FeedbackSettingsView } from '../features/settings/FeedbackSettingsView';
import { GroupProjectsSettingsView } from '../features/settings/GroupProjectsSettingsView';
import { SettingsHostBar } from '../features/settings/SettingsHostBar';
import { useSettingsHost } from '../features/settings/settingsHostStore';
import { RepositoryImportsSettingsView } from '../features/settings/RepositoryImportsSettingsView';
import { RemoteDispatcherSettingsView } from '../features/settings/RemoteDispatcherSettingsView';
import { RemoteSmartRoutingSettingsView } from '../features/settings/RemoteSmartRoutingSettingsView';
import { RemoteUpdatesSettingsView } from '../features/settings/RemoteUpdatesSettingsView';
import { RemoteProjectSettingsView } from '../features/settings/RemoteProjectSettingsView';
import {
  RemoteAboutSettingsView,
  RemoteAnnexSettingsView,
  RemoteDisplaySettingsView,
  RemoteEditorSettingsView,
  RemoteExperimentalSettingsView,
  RemoteGoobersSettingsView,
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
} from '../features/settings/RemoteSettingsPages';
import { remoteControlReason, remoteSurfaceReason } from '../features/settings/remoteCapabilityReasons';

function RemoteSettingsContent({
  satelliteId,
  hostName,
  settingsContext,
  settingsSubPage,
}: {
  satelliteId: string;
  hostName: string;
  settingsContext: 'app' | string;
  settingsSubPage: import('../../shared/types').SettingsSubPage;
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
  if (settingsSubPage === 'helpers') return <RemoteHelpersPage key={key} {...props} />;
  if (settingsSubPage === 'actions') return <ActionsSettingsView key={key} remoteHost={{ host: props.fingerprint, label: props.hostName }} />;
  if (settingsSubPage === 'orchestrators') return <RemoteOrchestratorSettingsView key={key} {...props} />;
  if (settingsSubPage === 'display') return <RemoteDisplaySettingsView key={key} {...props} />;
  if (settingsSubPage === 'annex' || settingsSubPage === 'annex-control') return <RemoteAnnexSettingsView key={key} {...props} />;
  if (settingsSubPage === 'repository-imports') return <RepositoryImportsSettingsView key={key} />;
  if (settingsSubPage === 'managed-templates') return <RemoteTemplatesSettingsView key={key} {...props} />;
  if (settingsSubPage === 'managed-blocks') return <RemoteManagedPartLibraryView key={`${key}:block`} kind="block" {...props} />;
  if (settingsSubPage === 'managed-skills') return <RemoteManagedPartLibraryView key={`${key}:skill`} kind="skill" {...props} />;
  if (settingsSubPage === 'managed-mcp') return <RemoteManagedPartLibraryView key={`${key}:mcp`} kind="mcp" {...props} />;
  if (settingsSubPage === 'managed-orchestration') return <OrchestrationSettingsView />;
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
  if (settingsSubPage === 'notifications') return <RemoteNotificationsSettingsView key={key} {...props} />;
  if (settingsSubPage === 'plugins' || settingsSubPage === 'plugin-detail') return <RemotePluginsSettingsView key={key} {...props} />;
  if (settingsSubPage === 'goobers') return <RemoteGoobersSettingsView key={key} {...props} />;
  if (settingsSubPage === 'logging') return <RemoteLoggingSettingsView key={key} {...props} />;
  if (settingsSubPage === 'experimental') return <RemoteExperimentalSettingsView key={key} {...props} />;
  if (settingsSubPage === 'feedback') {
    return (
      <RemoteReadOnlySettingsPage
        title="Feedback"
        description="Send feedback and manage held reports."
        fieldLabel="Feedback"
        reason={remoteSurfaceReason('app.feedback', props.hostName)}
        testId="remote-feedback-settings"
      />
    );
  }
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

export function MainContentView() {
  const explorerTab = useUIStore((s) => s.explorerTab);
  const settingsSubPage = useUIStore((s) => s.settingsSubPage);
  const settingsContext = useUIStore((s) => s.settingsContext);
  const activeAgentId = useAgentStore((s) => s.activeAgentId);
  const localAgents = useAgentStore((s) => s.agents);
  const remoteAgents = useRemoteProjectStore((s) => s.remoteAgents);
  const agentSettingsOpenFor = useAgentStore((s) => s.agentSettingsOpenFor);
  const selectedCompletedId = useQuickAgentStore((s) => s.selectedCompletedId);
  const completedAgentsMap = useQuickAgentStore((s) => s.completedAgents);
  const selectCompleted = useQuickAgentStore((s) => s.selectCompleted);
  const dismissCompleted = useQuickAgentStore((s) => s.dismissCompleted);
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const { findAgentPopout } = usePopouts();
  const isRemoteProject = activeProjectId ? isRemoteProjectId(activeProjectId) : false;
  const pluginMatchState = useRemoteProjectStore((s) => s.pluginMatchState);
  const agents = isRemoteProject ? { ...localAgents, ...remoteAgents } : localAgents;
  const satellitePaused = useAnnexClientStore((s) => s.satellitePaused);
  const satellites = useAnnexClientStore((s) => s.satellites);
  const settingsHost = useSettingsHost();

  // Determine if the active remote project's satellite is disconnected
  const remoteParsed = activeProjectId && isRemoteProject ? parseNamespacedId(activeProjectId) : null;
  const activeSatellite = remoteParsed
    ? satellites.find((s) => s.id === remoteParsed.satelliteId || s.fingerprint === remoteParsed.satelliteId)
    : null;
  const isSatelliteDisconnected = activeSatellite ? activeSatellite.state !== 'connected' : false;

  // Track whether the agent terminal should receive focus.
  // Must transition false→true to trigger AgentTerminal's focus useEffect,
  // including on project switches where explorerTab stays 'agents'.
  const isAgentView = explorerTab === 'agents';
  const [terminalFocused, setTerminalFocused] = useState(false);
  const prevProjectIdRef = useRef(activeProjectId);

  useEffect(() => {
    if (!isAgentView) {
      setTerminalFocused(false);
      return;
    }

    const projectChanged = prevProjectIdRef.current !== activeProjectId;
    prevProjectIdRef.current = activeProjectId;

    if (projectChanged) {
      // Force a false→true transition so AgentTerminal re-focuses
      setTerminalFocused(false);
      const raf = requestAnimationFrame(() => setTerminalFocused(true));
      return () => cancelAnimationFrame(raf);
    }

    setTerminalFocused(true);
  }, [isAgentView, activeProjectId]);

  const selectedCompleted = useMemo(() => {
    if (!selectedCompletedId) return null;
    for (const records of Object.values(completedAgentsMap)) {
      const found = records.find((r) => r.id === selectedCompletedId);
      if (found) return found;
    }
    return null;
  }, [selectedCompletedId, completedAgentsMap]);

  if (explorerTab === 'agents') {
    const rawAgent = activeAgentId ? agents[activeAgentId] : null;
    // Guard: never show an agent from a different project
    const activeAgent = rawAgent && rawAgent.projectId === activeProjectId ? rawAgent : null;

    if (
      agentSettingsOpenFor &&
      agentSettingsOpenFor === activeAgentId &&
      activeAgent &&
      activeAgent.kind === 'durable'
    ) {
      return <AgentSettingsView key={activeAgent.id} agent={activeAgent} />;
    }

    // Show placeholder when this agent is popped out
    if (activeAgentId) {
      const agentPopout = findAgentPopout(activeAgentId);
      if (agentPopout) {
        return (
          <PoppedOutPlaceholder
            type="agent"
            name={activeAgent?.name}
            agentId={activeAgentId}
            windowId={agentPopout.windowId}
          />
        );
      }
    }

    if (!activeAgent) {
      if (selectedCompleted?.headless) {
        // A headless run keeps its monitor layout after it ends (#2019)
        return (
          <HeadlessRunFinished
            key={selectedCompleted.id}
            completed={selectedCompleted}
            onDismiss={() => selectCompleted(null)}
            onDelete={() => {
              if (activeProjectId) dismissCompleted(activeProjectId, selectedCompleted.id);
              selectCompleted(null);
            }}
            onRetried={() => {
              dismissCompleted(selectedCompleted.projectId, selectedCompleted.id);
              selectCompleted(null);
            }}
          />
        );
      }
      if (selectedCompleted) {
        return (
          <QuickAgentGhost
            completed={selectedCompleted}
            onDismiss={() => selectCompleted(null)}
            onDelete={() => {
              if (activeProjectId) dismissCompleted(activeProjectId, selectedCompleted.id);
              selectCompleted(null);
            }}
          />
        );
      }
      return (
        <div className="relative flex items-center justify-center h-full bg-ctp-base" data-testid="no-active-agent">
          <div className="text-center text-ctp-subtext0">
            <p className="text-lg mb-2">No active agent</p>
            <p className="text-sm">Add an agent from the sidebar to get started</p>
          </div>
          {isSatelliteDisconnected && activeSatellite && (
            <SatelliteDisconnectedOverlay
              satelliteId={activeSatellite.fingerprint}
              satelliteAlias={activeSatellite.alias}
              satelliteState={activeSatellite.state}
            />
          )}
        </div>
      );
    }

    // Headless quick runs get the run monitor from spawn to exit, including a
    // failed launch and the moment between exit and the finished record (#2019).
    if (activeAgent.headless && activeAgent.kind === 'quick') {
      return (
        <div className="relative h-full">
          <HeadlessAgentView key={activeAgent.id} agent={activeAgent} />
          {isSatelliteDisconnected && activeSatellite && (
            <SatelliteDisconnectedOverlay
              satelliteId={activeSatellite.fingerprint}
              satelliteAlias={activeSatellite.alias}
              satelliteState={activeSatellite.state}
            />
          )}
        </div>
      );
    }

    if (activeAgent.status === 'sleeping' || activeAgent.status === 'error') {
      return (
        <div className="relative h-full">
          <SleepingAgent agent={activeAgent} details />
          {isSatelliteDisconnected && activeSatellite && (
            <SatelliteDisconnectedOverlay
              satelliteId={activeSatellite.fingerprint}
              satelliteAlias={activeSatellite.alias}
              satelliteState={activeSatellite.state}
            />
          )}
        </div>
      );
    }

    // Other headless agents (durable) get the run monitor instead of a terminal
    if (activeAgent.headless) {
      return (
        <div className="relative h-full">
          <HeadlessAgentView agent={activeAgent} />
          {isSatelliteDisconnected && activeSatellite && (
            <SatelliteDisconnectedOverlay
              satelliteId={activeSatellite.fingerprint}
              satelliteAlias={activeSatellite.alias}
              satelliteState={activeSatellite.state}
            />
          )}
        </div>
      );
    }

    // Check if viewing a remote agent whose satellite has paused
    const remoteParts = activeAgentId ? parseNamespacedId(activeAgentId) : null;
    const isSatellitePaused = remoteParts ? satellitePaused[remoteParts.satelliteId] : false;

    return (
      <div className="relative h-full bg-ctp-base" data-testid="agent-terminal-view">
        <AgentRuntimePane
          key={activeAgent.id}
          agent={activeAgent}
          terminal={<AgentTerminal agentId={activeAgentId!} focused={terminalFocused} />}
        />
        {isSatellitePaused && (
          <div className="absolute inset-0 flex items-center justify-center bg-ctp-base/80 z-10">
            <div className="text-center">
              <div className="w-10 h-10 mx-auto mb-3 rounded-full bg-surface-2 flex items-center justify-center">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" className="text-ctp-subtext0">
                  <rect x="6" y="4" width="4" height="16" rx="1" />
                  <rect x="14" y="4" width="4" height="16" rx="1" />
                </svg>
              </div>
              <p className="text-sm text-ctp-subtext0 font-medium">Remote control paused</p>
              <p className="text-xs text-ctp-overlay0 mt-1">{activeSatellite?.alias || 'That computer'} has paused remote control.</p>
            </div>
          </div>
        )}
        {isSatelliteDisconnected && activeSatellite && (
          <SatelliteDisconnectedOverlay
            satelliteId={activeSatellite.fingerprint}
            satelliteAlias={activeSatellite.alias}
            satelliteState={activeSatellite.state}
          />
        )}
      </div>
    );
  }

  if (explorerTab === 'settings') {
    const projectId = settingsContext !== 'app' ? settingsContext : undefined;
    const hideNestedHostSelect = satellites.length > 0;
    const renderLocalPage = () => {
      if (settingsSubPage === 'orchestrators') return <OrchestratorSettingsView projectId={projectId} />;
      if (settingsSubPage === 'notifications') return <NotificationSettingsView projectId={projectId} />;
      if (settingsSubPage === 'logging') return <LoggingSettingsView />;
      if (settingsSubPage === 'display') return <DisplaySettingsView />;
      if (settingsSubPage === 'editor') return <EditorSettingsView />;
      if (settingsSubPage === 'plugin-detail') return <PluginDetailSettings />;
      if (settingsSubPage === 'plugins') return <PluginListSettings />;
      // One page for the whole network (#3067); the old Annex control id still opens it.
      if (settingsSubPage === 'annex' || settingsSubPage === 'annex-control') return <AnnexNetworkSettingsView />;
      if (settingsSubPage === 'repository-imports') return <RepositoryImportsSettingsView />;
      if (settingsSubPage === 'updates') return <UpdateSettingsView />;
      if (settingsSubPage === 'whats-new') return <WhatsNewSettingsView />;
      if (settingsSubPage === 'keyboard-shortcuts') return <KeyboardShortcutsSettingsView />;
      if (settingsSubPage === 'experimental') return <ExperimentalSettingsView />;
      if (settingsSubPage === 'goobers') return <GoobersSettingsView />;
      if (settingsSubPage === 'helpers') return <HelpersSettingsView hideComputerSelect={hideNestedHostSelect} />;
      if (settingsSubPage === 'smart-selection') return <SmartSelectionSettingsView />;
      if (settingsSubPage === 'usage') return <UsageSettingsView />;
      if (settingsSubPage === 'dispatcher') return <DispatcherSettingsView />;
      if (settingsSubPage === 'actions') return <ActionsSettingsView hideComputerSelect={hideNestedHostSelect} />;
      if (settingsSubPage === 'group-projects') return <GroupProjectsSettingsView />;
      if (settingsSubPage === 'managed-blocks') return <PartLibraryView key="block" kind="block" />;
      if (settingsSubPage === 'managed-skills') return <PartLibraryView key="skill" kind="skill" />;
      if (settingsSubPage === 'managed-mcp') return <PartLibraryView key="mcp" kind="mcp" />;
      if (settingsSubPage === 'managed-templates') return <TemplatesSettingsView />;
      if (settingsSubPage === 'managed-orchestration') return <OrchestrationSettingsView />;
      if (settingsSubPage === 'managed-switch') return <SwitchAgentsSettingsView />;
      if (settingsSubPage === 'feedback') return <FeedbackSettingsView />;
      if (settingsSubPage === 'about') return <AboutSettingsView />;
      return <ProjectSettings projectId={projectId} />;
    };

    const page = settingsHost.satellite && settingsHost.hostId
      ? (
        <RemoteSettingsContent
          satelliteId={settingsHost.hostId}
          hostName={settingsHost.hostName}
          settingsContext={settingsContext}
          settingsSubPage={settingsSubPage}
        />
      )
      : renderLocalPage();

    // Keep the settings-shell wrapper mounted regardless of satellites.length so
    // pairing the first device (0 -> 1) or removing the last (1 -> 0) never unmounts
    // the active Settings page (e.g. an open Annex PairingWizard confirmation).
    return (
      <div className="flex flex-col h-full min-h-0 bg-ctp-base" data-testid="settings-shell">
        <SettingsHostBar />
        <div className="flex-1 min-h-0">{page}</div>
      </div>
    );
  }

  // Plugin tabs (prefixed with "plugin:")
  if (explorerTab.startsWith('plugin:')) {
    const pluginId = explorerTab.slice('plugin:'.length);

    // Security gate: block plugin rendering unless explicitly annex-enabled on remote projects.
    // Only enforce once satellite snapshot has loaded (matches !== undefined).
    if (isRemoteProject && activeProjectId) {
      const parsed = parseNamespacedId(activeProjectId);
      if (parsed) {
        const matches = pluginMatchState[parsed.satelliteId];
        if (matches !== undefined) {
          const match = matches.find((p) => p.id === pluginId);
          if (!match?.annexEnabled) {
            return <AnnexDisabledView pluginName={match?.name || pluginId} />;
          }
        }
      }
    }

    return (
      <div className="relative h-full">
        <PluginContentView pluginId={pluginId} mode="project" />
        {isSatelliteDisconnected && activeSatellite && (
          <SatelliteDisconnectedOverlay
            satelliteId={activeSatellite.fingerprint}
            satelliteAlias={activeSatellite.alias}
            satelliteState={activeSatellite.state}
          />
        )}
      </div>
    );
  }

  return (
    <div className="flex items-center justify-center h-full bg-ctp-base">
      <p className="text-ctp-subtext0">
        Select a tab from the explorer
      </p>
    </div>
  );
}
