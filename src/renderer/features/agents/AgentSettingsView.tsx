import { memo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { Agent } from '../../../shared/types';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { ImageCropDialog } from '../../components/ImageCropDialog';
import { useAgentStore } from '../../stores/agentStore';
import { useChatStore } from '../../stores/chatStore';
import { useProjectStore } from '../../stores/projectStore';
import { isRemoteAgentId, isRemoteProjectId } from '../../stores/remoteProjectStore';
import { AgentActionsPage } from '../actions/AgentActionsPage';
import { ManagedBuilder, PreviewPane } from '../managed/ManagedBuilder';
import { ManagedHelperTemplateField } from '../managed/ManagedAgentSettingsFields';
import { AgentConfigRecoveryNotice } from './AgentConfigRecoveryNotice';
import { AgentGrantsSettings } from './AgentGrantsSettings';
import { AGENT_SETTINGS_PAGES, type AgentSettingsPage } from './agentSettingsPages';
import { PageTitle, SectionHeading } from './agentSettingsUi';
import { CliConfigScopesSection } from './CliConfigScopesSection';
import { reportedSkillsFor } from './details/reported-skills';
import { AgentHelpersSettings } from './helpers/AgentHelpersSettings';
import { RemoteAgentSettingsView } from './RemoteAgentSettingsView';
import { AgentGeneralPage, AgentManagedSettings, AgentMcpPage, AgentRuntimeFields } from './settings/agentSections';
import { agentConfigWriter } from './settings/agentWrites';
import { ClassicSection } from './settings/ClassicSection';
import { conventionLabels } from './settings/conventionLabels';
import { InstructionsPage } from './settings/InstructionsPage';
import { LeaveSettingsDialog } from './settings/LeaveSettingsDialog';
import { pageSubtitles } from './settings/pageSubtitles';
import { PermissionsPage } from './settings/PermissionsPage';
import { QuickDefaultsPage } from './settings/QuickDefaultsPage';
import { SaveBar } from './settings/SaveBar';
import { ClassicHeader, ReloadButton, RunningLine } from './settings/SettingsChrome';
import { ShellDrawer } from './settings/ShellDrawer';
import { useAgentCli } from './settings/useAgentCli';
import { useAgentConfigRead } from './settings/useAgentConfigRead';
import { useAgentIdentity } from './settings/useAgentIdentity';
import { useConfirmedSave } from './settings/useConfirmedSave';
import { useInstructionsSettings } from './settings/useInstructionsSettings';
import { useLaunchWrapper } from './settings/useLaunchWrapper';
import { useManagedSetup } from './settings/useManagedSetup';
import { usePermissionRules } from './settings/usePermissionRules';
import { useQuickDefaults } from './settings/useQuickDefaults';
import { useRuntimeSettings } from './settings/useRuntimeSettings';
import { useSaveBar } from './settings/useSaveBar';
import { useSettingsPageRouting } from './settings/useSettingsPageRouting';
import { SkillsSection } from './SkillsSection';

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
    return chat && {
      agentId: chat.agentId, level: chat.level, provider: chat.provider, cliVersion: chat.cliVersion,
      providerSkills: chat.providerSkills, sessionId: chat.sessionId, driver: chat.driver, nativeSessionId: chat.nativeSessionId,
    };
  }));
  const reportedSkills = reportedSkillsFor(agent, chatView, agentProject);

  const managed = useManagedSetup({ agent, projectPath, readConfig });
  const { isManaged: isManagedAgent, builderAgent, builderTarget } = managed;
  const { pageMode, page, hiddenPages } = useSettingsPageRouting({ agent, isManaged: isManagedAgent, managedLoadedFor: managed.loadedFor });

  // Each page gets its data from a hook.
  const identity = useAgentIdentity({ agent, projectPath, iconPickerPath: activeProject?.path || '', saves });
  const quick = useQuickDefaults({
    projectPath, agentId: agent.id, refreshKey, readConfig, writeConfig,
    models: cli.models, modelsLoading: cli.modelsLoading,
  });
  const runtime = useRuntimeSettings({
    agent, projectPath, cli, managed: isManagedAgent, refreshKey, rereadKey: quick.readAttempt, readConfig, writeConfig, saves,
  });
  const wrapper = useLaunchWrapper({ projectPath, agentId: agent.id, refreshKey, readConfig, writeConfig, saves });
  const instructions = useInstructionsSettings({ agent, orchestrator: cli.id, worktreePath, projectPath, refreshKey });
  const permissions = usePermissionRules({ worktreePath, projectPath, refreshKey });
  const bar = useSaveBar({ instructions, permissions, quick });

  // ── Pieces ─────────────────────────────────────────────────────

  const labels = conventionLabels(cli.info?.conventions);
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
      persona={runtime.persona} runtimeFields={runtimeFields} pageMode={pageMode} />
  );
  const instructionsEditor = (
    <InstructionsPage
      instructions={instructions}
      disabled={isRunning}
      ownFolder={!!worktreePath && worktreePath !== projectPath}
      folderLabel={relativeWorktree}
    />
  );
  const skillsSection = (
    <SkillsSection
      agentId={agent.id}
      worktreePath={worktreePath}
      projectPath={projectPath}
      disabled={isRunning}
      refreshKey={refreshKey}
      pathLabel={labels.skillsFolder}
      providerName={cli.name === 'this CLI' ? undefined : cli.name}
      scope={agent.worktreePath ? 'agent' : 'project'}
      reported={isRunning ? reportedSkills : undefined}
      hideTitle={pageMode}
      onDirtyChange={bar.sections.skillsDirty}
      onCountChange={bar.sections.skillsCount}
    />
  );
  const mcpSections = (
    <AgentMcpPage agent={agent} projectPath={projectPath} worktreePath={worktreePath} codex={providerDescriptor(cli.id)?.providerLocalMcpFile?.format === 'toml'}
      refreshKey={refreshKey} pathLabel={labels.mcpFile} hideTitle={pageMode} sections={bar.sections} wrapper={wrapper} />
  );
  const permissionsEditor = <PermissionsPage supported={labels.permissionRules} permissions={permissions} disabled={isRunning} />;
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
  const canOrchestrate = !agent.parentAgentId && !isRemoteProjectId(agent.projectId);
  const helpersSettings = !hiddenPages.includes('helpers') || (isManagedAgent && canOrchestrate) ? (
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
  const grantsSettings = hiddenPages.includes('grants') ? null : <AgentGrantsSettings agent={agent} projectPath={projectPath} refreshKey={refreshKey} />;
  const grantsSection = grantsSettings && <ClassicSection page="grants" title="Clubhouse permissions">{grantsSettings}</ClassicSection>;
  // Actions (#2954): on this machine only.
  const actionsPage = hiddenPages.includes('actions') ? null : <AgentActionsPage agentId={agent.id} agentName={agent.name} projectId={agent.projectId} />;
  const actionsSection = actionsPage && <ClassicSection page="actions" title="Actions" sub={`Actions that involve ${agent.name}`}>{actionsPage}</ClassicSection>;

  // ── Page content ───────────────────────────────────────────────

  let body: React.ReactNode;
  if (pageMode) {
    const sub = pageSubtitles({
      agentName: agent.name, isRunning, managed: isManagedAgent && !!builderAgent,
      instructionsFile: labels.instructionsFile, permissionsFile: labels.permissionsFile,
    });
    const content: Record<AgentSettingsPage, React.ReactNode> = {
      general,
      instructions: instructionsEditor,
      skills: skillsSection,
      mcp: mcpSections,
      settings: managedSettings,
      grants: grantsSettings,
      permissions: permissionsEditor,
      helpers: helpersSettings,
      quick: quickDefaults,
      actions: actionsPage,
      preview: isManagedAgent && builderAgent ? <PreviewPane agent={builderAgent} /> : null,
    };
    if (isManagedAgent && builderTarget) {
      const targetWithProvider = builderTarget.kind === 'agent'
        ? { ...builderTarget, agent: { ...builderTarget.agent, providerId: cli.id } }
        : builderTarget;
      content.instructions = <ManagedBuilder target={targetWithProvider} tab="instructions" />;
      content.skills = (
        <div className="flex flex-col gap-6">
          <ManagedBuilder target={targetWithProvider} tab="skills" />
          <section aria-label="Managed plugins" className="pt-4 border-t border-surface-0">
            <h3 className="text-[13px] font-semibold text-ctp-text mb-2">Managed plugins</h3>
            <ManagedBuilder target={targetWithProvider} tab="plugins" />
          </section>
        </div>
      );
      content.mcp = <ManagedBuilder target={targetWithProvider} tab="mcp" />;
    }
    // Every page stays mounted and only the selected one shows, so edits held
    // inside a page (an open skill editor, .mcp.json) survive a page switch.
    body = AGENT_SETTINGS_PAGES.filter(({ page: p }) => !hiddenPages.includes(p)).map(({ page: p, label }) => (
      <div key={p} data-testid={`agent-settings-page-${p}`} hidden={p !== page}>
        <PageTitle title={label} sub={sub[p]} right={p === page ? reloadButton : undefined} />
        {content[p]}
      </div>
    ));
  } else if (isManagedAgent && builderAgent && builderTarget) {
    const targetWithProvider = builderTarget.kind === 'agent'
      ? { ...builderTarget, agent: { ...builderTarget.agent, providerId: cli.id } }
      : builderTarget;
    // Classic shell, managed agent: Clubhouse writes its instructions, skills and
    // MCP files at every start, so the builder takes the place of the file editors.
    const builderNote = isRunning ? 'Changes apply when the next session starts' : undefined;
    body = (
      <>
        <ClassicSection page="settings">{managedSettings}</ClassicSection>
        <ClassicSection page="skills" title="Skills" sub={builderNote ?? `Copied into ${agent.name}'s folder at its next start`}>
          <ManagedBuilder target={targetWithProvider} tab="skills" />
        </ClassicSection>
        <ClassicSection page="instructions" title="Instructions" sub={builderNote ?? `In the order ${agent.name} reads them`}>
          <ManagedBuilder target={targetWithProvider} tab="instructions" />
        </ClassicSection>
        <ClassicSection page="mcp" title="MCP servers" sub={builderNote ?? 'Sign-in comes from your environment'}>
          <ManagedBuilder target={targetWithProvider} tab="mcp" />
        </ClassicSection>
        <ClassicSection page="skills" title="Managed plugins" sub={builderNote ?? 'Skills and always-on rules delivered; scoped rules, MCPs and hooks stay inert'}>
          <ManagedBuilder target={targetWithProvider} tab="plugins" />
        </ClassicSection>
        {general}
        {grantsSection}
        <ClassicSection page="preview" title="Preview" sub={`What ${agent.name} gets at its next start`}>
          <PreviewPane agent={builderAgent} />
        </ClassicSection>
        <SectionHeading title="Quick agent defaults" sub={`Defaults for desktop quick runs with ${agent.name} as parent`} />
        {quickDefaults}
        {actionsSection}
      </>
    );
  } else {
    body = (
      <>
        {general}
        {skillsSection}
        <SectionHeading title="Instructions" sub={<span className="font-mono">{labels.instructionsFile}</span>} />
        {instructionsEditor}
        {mcpSections}
        {grantsSection}
        <SectionHeading title="Allow and deny rules" sub={<span className="font-mono">{labels.permissionsFile}</span>} />
        {permissionsEditor}
        {helpersSettings}
        <SectionHeading title="Quick agent defaults" sub={`Defaults for desktop quick runs with ${agent.name} as parent`} />
        {quickDefaults}
        {actionsSection}
      </>
    );
  }

  return (
    <div data-testid="agent-settings" className="h-full flex flex-col bg-ctp-base overflow-hidden">
      {projectPath && <AgentConfigRecoveryNotice projectId={agent.projectId} projectPath={projectPath} />}
      {!pageMode && <ClassicHeader agent={agent} iconUrl={identity.iconDataUrl} right={reloadButton} />}

      <div className="@container flex-[2] min-h-0 overflow-y-auto">
        <div className={`${(!pageMode || page === 'instructions' || page === 'preview') ? 'max-w-[1200px]' : 'max-w-[720px]'} ${pageMode ? 'px-4 @min-[700px]:px-10 pt-7 pb-10' : 'px-6 pt-4 pb-10'}`}>
          {runningLine}
          {body}
          {(!pageMode || page === 'general') && <CliConfigScopesSection projectPath={projectPath} agentId={agent.id} refreshKey={refreshKey} />}
        </div>
      </div>

      <SaveBar bar={bar} isRunning={isRunning} pageMode={pageMode} />
      <ShellDrawer agentId={agent.id} worktreePath={worktreePath} label={relativeWorktree} pageMode={pageMode} />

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
