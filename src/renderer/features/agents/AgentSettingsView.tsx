import { memo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { Agent } from '../../../shared/types';
import { textRole } from '../../components/typography';
import { ImageCropDialog } from '../../components/ImageCropDialog';
import { useAgentStore } from '../../stores/agentStore';
import { useChatStore } from '../../stores/chatStore';
import { useProjectStore } from '../../stores/projectStore';
import { isRemoteAgentId, isRemoteProjectId } from '../../stores/remoteProjectStore';
import { AgentActionsPage } from '../actions/AgentActionsPage';
import { ManagedBuilder, PreviewPane } from '../managed/ManagedBuilder';
import { RemoteMcpServers } from '../remote-mcp/RemoteMcpServers';
import { ManagedHelperTemplateField } from '../managed/ManagedAgentSettingsFields';
import { AgentConfigRecoveryNotice } from './AgentConfigRecoveryNotice';
import { AgentGrantsSettings } from './AgentGrantsSettings';
import { AGENT_SETTINGS_PAGES, type AgentSettingsPage } from './agentSettingsPages';
import { PageTitle } from './agentSettingsUi';
import { CliConfigScopesSection } from './CliConfigScopesSection';
import { AgentHelpersSettings } from './helpers/AgentHelpersSettings';
import { RemoteAgentSettingsView } from './RemoteAgentSettingsView';
import { AgentGeneralPage, AgentManagedSettings, AgentRuntimeFields } from './settings/agentSections';
import { agentConfigWriter } from './settings/agentWrites';
import { LeaveSettingsDialog } from './settings/LeaveSettingsDialog';
import { pageSubtitles } from './settings/pageSubtitles';
import { QuickDefaultsPage } from './settings/QuickDefaultsPage';
import { SaveBar } from './settings/SaveBar';
import { ReloadButton, RunningLine } from './settings/SettingsChrome';
import { ShellDrawer } from './settings/ShellDrawer';
import { useAgentCli } from './settings/useAgentCli';
import { useAgentConfigRead } from './settings/useAgentConfigRead';
import { useAgentIdentity } from './settings/useAgentIdentity';
import { useConfirmedSave } from './settings/useConfirmedSave';
import { useManagedSetup } from './settings/useManagedSetup';
import { useQuickDefaults } from './settings/useQuickDefaults';
import { useRuntimeSettings } from './settings/useRuntimeSettings';
import { useSaveBar } from './settings/useSaveBar';
import { useSettingsPageRouting } from './settings/useSettingsPageRouting';

interface Props {
  agent: Agent;
}

export function AgentSettingsView({ agent }: Props) {
  if (isRemoteAgentId(agent.id) || isRemoteProjectId(agent.projectId)) {
    return <RemoteAgentSettingsView key={agent.id} agent={agent} />;
  }
  return <LocalAgentSettingsView agent={agent} />;
}

// Memoized and subscribed field by field (#4352): the panel above re-renders on every agent's
// change, and this view is too large to follow it.
const LocalAgentSettingsView = memo(function LocalAgentSettingsView({ agent }: Props) {
  const isRunning = agent.status === 'running';
  const activeProject = useProjectStore((s) => s.projects.find((p) => p.id === s.activeProjectId));
  const agentProject = useProjectStore((s) => s.projects.find((p) => p.id === agent.projectId));
  const killAgent = useAgentStore((s) => s.killAgent);
  const worktreePath = agent.worktreePath || activeProject?.path || '';
  const projectPath = agentProject?.path;
  const [refreshKey, setRefreshKey] = useState(0);
  const readConfig = useAgentConfigRead();
  // Every row that saves on its own goes through this (#4352).
  const saves = useConfirmedSave(projectPath, agent.id);
  const writeConfig = agentConfigWriter(projectPath, agent.id);
  const cli = useAgentCli(agent, agentProject);
  // Only these fields, so a streamed reply doesn't re-render the view.
  const chatView = useChatStore(useShallow((s) => {
    const chat = s.agents[agent.id];
    return chat && { level: chat.level, provider: chat.provider, cliVersion: chat.cliVersion };
  }));

  const managed = useManagedSetup({ agent, projectPath, readConfig });
  const { isManaged: isManagedAgent, builderAgent, builderTarget } = managed;
  const { page, hiddenPages } = useSettingsPageRouting({ agent, isManaged: isManagedAgent, managedLoadedFor: managed.loadedFor });

  // Each page gets its data from a hook.
  const identity = useAgentIdentity({ agent, projectPath, iconPickerPath: activeProject?.path || '', saves });
  const quick = useQuickDefaults({
    projectPath, agentId: agent.id, refreshKey, readConfig, writeConfig,
    models: cli.models, modelsLoading: cli.modelsLoading,
  });
  const runtime = useRuntimeSettings({
    agent, projectPath, cli, managed: isManagedAgent, refreshKey, rereadKey: quick.readAttempt, readConfig, writeConfig, saves,
  });
  const bar = useSaveBar({ quick });

  // ── Pieces ─────────────────────────────────────────────────────

  const relativeWorktree = projectPath && worktreePath.startsWith(`${projectPath}/`)
    ? worktreePath.slice(projectPath.length + 1)
    : worktreePath;
  // Reload asks for the saved choices again. A draft keeps its edits until the new read arrives.
  const reloadButton = <ReloadButton onClick={() => setRefreshKey((k) => k + 1)} />;
  const runningLine = isRunning && <RunningLine managed={isManagedAgent} onSleep={() => killAgent(agent.id)} />;

  // Runtime: on General for a plain agent, on Settings for a managed one (#2895).
  const runtimeFields = <AgentRuntimeFields agent={agent} projectPath={projectPath} cli={cli} runtime={runtime} managed={isManagedAgent} session={chatView} />;
  const general = (
    <AgentGeneralPage agent={agent} projectPath={projectPath} identity={identity} managed={managed}
      persona={runtime.persona} runtimeFields={runtimeFields} />
  );
  const quickDefaults = (
    <QuickDefaultsPage
      quick={quick}
      agentName={agent.name}
      agentAccess={runtime.access}
      providerId={cli.id}
      cliName={cli.name}
      permissionsSupported={cli.permissionsSupported}
      models={cli.models}
      disabled={isRunning}
    />
  );

  // Orchestration (#2232): saved by its own controls, like the Orchestration card.
  // A managed agent has it on its Settings page, with its helper template (#2895).
  const helpersSettings = !agent.parentAgentId ? (
    <AgentHelpersSettings
      agent={agent}
      projectPath={projectPath}
      helperDefaults={isManagedAgent && projectPath ? <ManagedHelperTemplateField projectPath={projectPath} agentId={agent.id} /> : undefined}
    />
  ) : null;
  const managedSettings = isManagedAgent && projectPath
    ? <AgentManagedSettings agentId={agent.id} projectPath={projectPath} runtimeFields={runtimeFields} helpers={helpersSettings} />
    : null;

  // Clubhouse permissions (#2971): every local durable agent, managed or not. Each row saves on its own.
  const grantsSettings = <AgentGrantsSettings agent={agent} projectPath={projectPath} refreshKey={refreshKey} />;
  const actionsPage = <AgentActionsPage agentId={agent.id} agentName={agent.name} projectId={agent.projectId} />;

  // ── Page content ───────────────────────────────────────────────

  const sub = pageSubtitles({ agentName: agent.name, isRunning, isManaged: isManagedAgent });
  // Instructions, Skills and the shared MCP servers exist only for a managed agent, where the
  // builder holds them; a plain agent's files are edited outside Clubhouse (#3979).
  // Remote servers belong to one agent, managed or not.
  const builder = isManagedAgent && builderTarget
    ? (builderTarget.kind === 'agent' ? { ...builderTarget, agent: { ...builderTarget.agent, providerId: cli.id } } : builderTarget)
    : null;
  const content: Partial<Record<AgentSettingsPage, React.ReactNode>> = {
    general,
    instructions: builder && <ManagedBuilder target={builder} tab="instructions" />,
    skills: builder && (
      <div className="flex flex-col gap-6">
        <ManagedBuilder target={builder} tab="skills" />
        <section aria-label="Managed plugins" className="pt-4 border-t border-surface-0">
          <h3 className={`${textRole.sectionTitle} mb-2`}>Managed plugins</h3>
          <ManagedBuilder target={builder} tab="plugins" />
        </section>
      </div>
    ),
    mcp: (
      <>
        {builder && <ManagedBuilder target={builder} tab="mcp" />}
        <RemoteMcpServers agentId={agent.id} agentName={agent.name} />
      </>
    ),
    settings: managedSettings,
    grants: grantsSettings,
    helpers: helpersSettings,
    quick: quickDefaults,
    actions: actionsPage,
    preview: isManagedAgent && builderAgent ? <PreviewPane agent={builderAgent} /> : null,
  };
  // Every page stays mounted and only the selected one shows, so edits held
  // inside a page (an open skill editor) survive a page switch.
  const body = AGENT_SETTINGS_PAGES.filter(({ page: p }) => !hiddenPages.includes(p)).map(({ page: p, label }) => (
    <div key={p} data-testid={`agent-settings-page-${p}`} hidden={p !== page}>
      <PageTitle title={label} sub={sub[p]} right={p === page ? reloadButton : undefined} />
      {content[p]}
    </div>
  ));

  return (
    <div data-testid="agent-settings" className="h-full flex flex-col bg-ctp-base overflow-hidden">
      {projectPath && <AgentConfigRecoveryNotice projectId={agent.projectId} projectPath={projectPath} />}

      <div className={`@container flex-[2] min-h-0 overflow-y-auto ${textRole.body}`}>
        <div className={`${page === 'instructions' || page === 'preview' ? 'max-w-[1200px]' : 'max-w-[1040px]'} px-4 @min-[700px]:px-10 pt-7 pb-10`}>
          {runningLine}
          {body}
          {page === 'general' && <CliConfigScopesSection projectPath={projectPath} agentId={agent.id} refreshKey={refreshKey} />}
        </div>
      </div>

      <SaveBar bar={bar} isRunning={isRunning} />
      <ShellDrawer agentId={agent.id} worktreePath={worktreePath} label={relativeWorktree} />

      {identity.cropImageDataUrl && (
        <ImageCropDialog
          imageDataUrl={identity.cropImageDataUrl}
          maskShape="circle"
          onConfirm={identity.confirmCrop}
          onCancel={identity.cancelCrop}
        />
      )}

      {runtime.cliChangeDialog}
      <LeaveSettingsDialog dirtyPages={bar.dirtyPages} />
    </div>
  );
});
