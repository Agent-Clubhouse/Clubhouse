import { CodexMcpSection } from './CodexMcpSection';
import { CliConfigScopesSection } from './CliConfigScopesSection';
import { RemoteAgentSettingsView } from './RemoteAgentSettingsView';
import { AgentConfigRecoveryNotice } from './AgentConfigRecoveryNotice';
import { memo, useEffect, useMemo, useState, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAgentConfigRead } from './settings/useAgentConfigRead';
import { useInstructionsSettings } from './settings/useInstructionsSettings';
import { InstructionsPage } from './settings/InstructionsPage';
import { usePermissionRules } from './settings/usePermissionRules';
import { PermissionsPage } from './settings/PermissionsPage';
import { useQuickDefaults } from './settings/useQuickDefaults';
import { QuickDefaultsPage } from './settings/QuickDefaultsPage';
import { useLaunchWrapper } from './settings/useLaunchWrapper';
import { LaunchWrapperSection } from './settings/LaunchWrapperSection';
import { useConfirmedSave } from './settings/useConfirmedSave';
import { agentConfigWriter } from './settings/agentWrites';
import { useAgentCli } from './settings/useAgentCli';
import { useAgentIdentity } from './settings/useAgentIdentity';
import { useRuntimeSettings } from './settings/useRuntimeSettings';
import { GeneralPage } from './settings/GeneralPage';
import { RuntimeFields } from './settings/RuntimeFields';
import type { Agent } from '../../../shared/types';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { HandshakeRetry } from './HandshakeRetry';
import { UtilityTerminal } from './UtilityTerminal';
import { ImageCropDialog } from '../../components/ImageCropDialog';
import { SkillsSection } from './SkillsSection';
import { reportedSkillsFor } from './details/reported-skills';
import { useChatStore } from '../../stores/chatStore';
import { McpJsonSection } from './McpJsonSection';
import { AgentAvatar } from './AgentAvatar';
import { Button } from '../../components/Button';
import { ConfirmDestructiveAction } from '../../components/ConfirmDestructiveAction';
import { useToastStore } from '../../stores/toastStore';
import { reportChromeActionFailed } from '../../chrome/telemetry';
import { useChromeFlagStore } from '../../chrome/chromeFlag';
import { AgentActionsPage } from '../actions/AgentActionsPage';
import {
  AGENT_SETTINGS_PAGES,
  useAgentSettingsPages,
  type AgentSettingsPage,
  requestCloseAgentSettings,
  hiddenAgentSettingsPages,
  type SaveHandle,
} from './agentSettingsPages';
import { isRemoteAgentId, isRemoteProjectId } from '../../stores/remoteProjectStore';
import { PageTitle, SectionHeading } from './agentSettingsUi';
import { AgentHelpersSettings } from './helpers/AgentHelpersSettings';
import { AgentGrantsSettings } from './AgentGrantsSettings';
import type { ManagedAgentSetup } from '../../../shared/managed-agents-types';
import { ManagedBuilder, PreviewPane } from '../managed/ManagedBuilder';
import { ManagedEffortField, ManagedHelperTemplateField, ManagedIdleSleepField } from '../managed/ManagedAgentSettingsFields';
import { ManagedGeneralSection } from '../managed/ManagedGeneralSection';
import { legacyUse } from '../managed/legacy';
import { isDispatcherAgent, useDispatcherStore } from '../dispatcher/dispatcherStore';
import { skillsFolderOf } from '../../../shared/skills-folder';
import { MoonIcon } from './chat/icons';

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
  const closeAgentSettings = useAgentStore((s) => s.closeAgentSettings);
  const activeProject = useProjectStore((s) => s.projects.find((p) => p.id === s.activeProjectId));
  const agentProject = useProjectStore((s) => s.projects.find((p) => p.id === agent.projectId));
  const isDispatcher = useDispatcherStore(() => isDispatcherAgent(agent));
  const readConfig = useAgentConfigRead();
  const worktreePath = agent.worktreePath || activeProject?.path || '';
  const projectPath = agentProject?.path;
  const [refreshKey, setRefreshKey] = useState(0);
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

  // The new chrome lists the pages in the sidebar and shows one at a time;
  // the classic shell stacks them on one page.
  const pageMode = useChromeFlagStore((s) => s.enabled);
  const page = useAgentSettingsPages((s) => s.page);
  const setPage = useAgentSettingsPages((s) => s.setPage);
  const setDirtyPages = useAgentSettingsPages((s) => s.setDirtyPages);
  const setCount = useAgentSettingsPages((s) => s.setCount);
  const resetPages = useAgentSettingsPages((s) => s.reset);
  const killAgent = useAgentStore((s) => s.killAgent);

  // Every agent opens on General with its shell closed.
  useEffect(() => {
    resetPages();
  }, [agent.id, resetPages]);

  // Clubhouse-managed agents (#2893): the setup on the agent's config, kept fresh as parts change.
  const [managedSetup, setManagedSetup] = useState<ManagedAgentSetup | null>(null);
  const [managedLoadedFor, setManagedLoadedFor] = useState<string | null>(null);
  const [clubhouseFeatures, setClubhouseFeatures] = useState(true);
  useEffect(() => {
    if (!projectPath || isRemoteProjectId(agent.projectId)) { setManagedSetup(null); return; }
    let cancelled = false;
    const load = () => {
      readConfig(projectPath, agent.id)
        .then((c) => { if (!cancelled) { setManagedSetup(c?.managed ?? null); setClubhouseFeatures(c?.clubhouseFeatures !== false); setManagedLoadedFor(agent.id); } })
        .catch(() => { /* telemetry-exempt: the General page shows the agent as unmanaged until a read works */ });
    };
    load();
    const off = window.clubhouse.managed.onChanged(load);
    return () => { cancelled = true; off(); };
  }, [projectPath, agent.id, agent.projectId]);
  const isManagedAgent = !!managedSetup;
  // One object per agent, so the builder doesn't see a new target on every render.
  const builderAgent = useMemo(
    () => (projectPath ? { projectPath, agentId: agent.id, agentName: agent.name } : null),
    [projectPath, agent.id, agent.name],
  );
  const builderTarget = useMemo(() => (builderAgent ? { kind: 'agent' as const, agent: builderAgent } : null), [builderAgent]);

  // Helpers (#2232): not for a helper or an agent on another machine, like the Orchestration card.
  const setHiddenPages = useAgentSettingsPages((s) => s.setHiddenPages);
  const hiddenPages = useMemo(
    () => hiddenAgentSettingsPages(agent, isRemoteProjectId(agent.projectId), !!managedSetup),
    [agent.parentAgentId, agent.projectId, !!managedSetup],
  );
  useEffect(() => {
    setHiddenPages(hiddenPages);
  }, [agent.id, hiddenPages, setHiddenPages]);
  const showHelpers = !hiddenPages.includes('helpers');

  // A page asked for by whoever opened settings ("What changed" asks for Preview),
  // selected once it shows for this agent: a managed agent's builder pages appear after its setup loads.
  const requestedPage = useAgentSettingsPages((s) => s.requestedPage);
  useEffect(() => {
    if (!requestedPage || requestedPage.agentId !== agent.id) return;
    if (requestedPage.page === 'runtime' && managedLoadedFor !== agent.id) return;
    const targetPage = requestedPage.page === 'runtime' ? (isManagedAgent ? 'settings' : 'general') : requestedPage.page;
    if (hiddenPages.includes(targetPage)) return;
    setPage(targetPage);
    // The classic shell stacks the pages: bring the asked-for section into view instead.
    if (!pageMode) document.getElementById(`agent-settings-section-${targetPage}`)?.scrollIntoView?.({ block: 'start' });
  }, [requestedPage, agent.id, hiddenPages, setPage, pageMode, managedLoadedFor, isManagedAgent]);

  // Shell in worktree: the sidebar row (new chrome) or the row under the page
  // (classic) opens it. It stays mounted once opened.
  const shellOpen = useAgentSettingsPages((s) => s.shellOpen);
  const setShellOpen = useAgentSettingsPages((s) => s.setShellOpen);
  const [shellHasOpened, setShellHasOpened] = useState(false);
  useEffect(() => {
    if (shellOpen) setShellHasOpened(true);
  }, [shellOpen]);

  const identity = useAgentIdentity({ agent, projectPath, iconPickerPath: activeProject?.path || '', saves });

  const handleStop = async () => {
    await killAgent(agent.id);
  };

  // Reload asks for the saved choices again. A draft keeps its edits until the new read arrives.
  const handleRefreshAll = () => setRefreshKey((k) => k + 1);

  // Text edits wait for the save bar. Each is a draft over what was last read or
  // confirmed, and belongs to what it edits (#4352).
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

  // Resolve file/dir labels from orchestrator conventions
  const conventions = cli.info?.conventions;
  const instructionsFileLabel = (() => {
    if (!conventions) return 'instructions';
    const { configDir, localInstructionsFile } = conventions;
    // Claude Code: CLAUDE.md lives at project root, not under configDir
    if (localInstructionsFile === 'CLAUDE.md') return 'CLAUDE.md';
    return `${configDir}/${localInstructionsFile}`;
  })();
  const skillsPathLabel = conventions ? `${skillsFolderOf(conventions)}/` : '.claude/skills/';
  const mcpPathLabel = conventions?.mcpConfigFile || '.mcp.json';
  const permissionsPathLabel = conventions?.permissionRules === false ? 'Not supported by this CLI' : conventions ? `${conventions.configDir}/${conventions.localSettingsFile}` : '.claude/settings.local.json';

  // ── One save bar ───────────────────────────────────────────────
  //
  // Text edits on this view (instructions, permissions, quick agent defaults)
  // and the .mcp.json section save and discard together. The skills editor
  // keeps its own Save and Cancel, but its open edits still mark the page and
  // guard leaving.

  const [sectionDirty, setSectionDirty] = useState<Record<SectionKey, boolean>>(NO_SECTION_DIRTY);
  const sectionHandles = useRef<Partial<Record<BarSectionKey, SaveHandle>>>({});
  const sectionCallbacks = useMemo(() => {
    const dirty = (key: SectionKey) => (d: boolean) => setSectionDirty((prev) => (prev[key] === d ? prev : { ...prev, [key]: d }));
    const register = (key: BarSectionKey) => (handle: SaveHandle | null) => {
      if (handle) sectionHandles.current[key] = handle;
      else delete sectionHandles.current[key];
    };
    const count = (p: AgentSettingsPage) => (n: number) => setCount(p, n);
    return {
      mcpDirty: dirty('mcp'), skillsDirty: dirty('skills'),
      mcpRegister: register('mcp'),
      skillsCount: count('skills'), mcpCount: count('mcp'),
    };
  }, [setCount]);

  /** What the bar saves and discards, in page order. */
  const barItems: BarItem[] = [];
  if (instructions.dirty) barItems.push({ key: 'instructions', name: 'instructions', save: instructions.save, discard: instructions.discard });
  if (sectionDirty.mcp) barItems.push({ key: 'mcp', name: 'MCP servers', save: () => sectionHandles.current.mcp?.save() ?? Promise.resolve(), discard: () => sectionHandles.current.mcp?.discard() });
  if (permissions.dirty) barItems.push({ key: 'permissions', name: 'permissions', save: permissions.save, discard: permissions.discard });
  if (quick.dirty) barItems.push({ key: 'quick', name: 'quick agent defaults', save: quick.save, discard: quick.discard });

  const dirtyPages = useMemo(() => {
    const dirty = new Set<AgentSettingsPage>();
    if (instructions.dirty) dirty.add('instructions');
    if (sectionDirty.skills) dirty.add('skills');
    if (sectionDirty.mcp) dirty.add('mcp');
    if (permissions.dirty) dirty.add('permissions');
    if (quick.dirty) dirty.add('quick');
    return AGENT_SETTINGS_PAGES.map((p) => p.page).filter((p) => dirty.has(p));
  }, [sectionDirty, instructions.dirty, permissions.dirty, quick.dirty]);

  useEffect(() => {
    setDirtyPages(dirtyPages);
  }, [dirtyPages, setDirtyPages]);

  const [savingAll, setSavingAll] = useState(false);
  const saving = savingAll || instructions.saving || permissions.saving || quick.saving;

  /** Saves every item; one failure doesn't stop the rest, and the toast says which saved. */
  const handleSaveAll = async () => {
    setSavingAll(true);
    const saved: string[] = [];
    const failed: string[] = [];
    for (const item of barItems) {
      try {
        await item.save();
        saved.push(item.name);
      } catch (err) {
        failed.push(item.name);
        reportChromeActionFailed('agent_settings_save', err);
      }
    }
    setSavingAll(false);
    if (failed.length > 0) {
      useToastStore.getState().addToast(
        saved.length > 0
          ? `Saved ${joinNames(saved)}. Couldn't save ${joinNames(failed)}.`
          : `Couldn't save ${joinNames(failed)}.`,
        'error',
      );
    }
  };

  const handleDiscard = () => {
    for (const item of barItems) item.discard();
  };

  // ── Leaving with unsaved edits ─────────────────────────────────

  const pendingLeave = useAgentSettingsPages((s) => s.pendingLeave);
  const setPendingLeave = useAgentSettingsPages((s) => s.setPendingLeave);

  // Nothing here is unsaved once the view is gone.
  useEffect(() => () => setDirtyPages([]), [setDirtyPages]);
  const dirtyPageNames = dirtyPages.map((p) => AGENT_SETTINGS_PAGES.find((x) => x.page === p)?.label ?? p);

  // ── Pieces ─────────────────────────────────────────────────────

  const relativeWorktree = projectPath && worktreePath.startsWith(`${projectPath}/`)
    ? worktreePath.slice(projectPath.length + 1)
    : worktreePath;
  const stopFirst = isRunning ? 'Put the agent to sleep to change this' : undefined;

  const reloadButton = (
    <Button
      kind="quiet"
      onClick={handleRefreshAll}
      title="Reload from disk"
      aria-label="Reload from disk"
      data-testid="agent-settings-reload"
      icon={(
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 2v6h-6" />
          <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
          <path d="M3 22v-6h6" />
          <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
        </svg>
      )}
    />
  );

  const runningLine = isRunning && (
    <div data-testid="agent-settings-running" className="h-10 mb-2 flex items-center gap-2 border-b border-surface-0 text-[13px]">
      <span className="w-2 h-2 rounded-full flex-shrink-0 bg-ctp-success" aria-hidden="true" />
      <span className="text-ctp-text">Working</span>
      <span className="text-xs text-ctp-overlay1 truncate">{isManagedAgent ? 'Put the agent to sleep to change its name or CLI. Other changes apply when it restarts.' : 'Put the agent to sleep to change these settings.'}</span>
      <Button
        kind="ghost"
        onClick={handleStop}
        className="ml-auto"
        icon={<MoonIcon />}
      >
        Sleep
      </Button>
    </div>
  );

  // Runtime: on General for a plain agent, on Settings for a managed one (#2895).
  const runtimeFields = (
    <RuntimeFields
      runtime={runtime}
      cli={cli}
      isRunning={isRunning}
      managed={isManagedAgent}
      remote={isRemoteProjectId(agent.projectId)}
      session={chatView}
      effortField={isManagedAgent && projectPath
        ? <ManagedEffortField projectPath={projectPath} agentId={agent.id} orchestrator={cli.id} model={runtime.savedModel} />
        : null}
      handshakeRetry={runtime.viewOffered && projectPath && !isRemoteProjectId(agent.projectId)
        ? <HandshakeRetry projectPath={projectPath} agentId={agent.id} provider={cli.id} runtime={runtime.view} />
        : null}
    />
  );

  const general = (
    <GeneralPage
      agent={agent}
      identity={identity}
      disabled={isRunning}
      runtime={!isManagedAgent && runtimeFields}
      managedSection={projectPath && !isRemoteProjectId(agent.projectId) ? (
        <ManagedGeneralSection
          projectPath={projectPath}
          agentId={agent.id}
          agentName={agent.name}
          setup={managedSetup}
          clubhouseFeatures={clubhouseFeatures}
          onClubhouseFeaturesChange={setClubhouseFeatures}
          isRunning={isRunning}
          legacy={isDispatcher ? null : legacyUse({ managed: managedSetup ?? undefined, persona: runtime.persona })}
        />
      ) : null}
      sharedFilesNote={!isManagedAgent && !pageMode}
    />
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
      pathLabel={skillsPathLabel}
      providerName={cli.name === 'this CLI' ? undefined : cli.name}
      scope={agent.worktreePath ? 'agent' : 'project'}
      reported={isRunning ? reportedSkills : undefined}
      hideTitle={pageMode}
      onDirtyChange={sectionCallbacks.skillsDirty}
      onCountChange={sectionCallbacks.skillsCount}
    />
  );

  const mcpSections = (
    <>
      {cli.id === 'codex-cli' ? <CodexMcpSection
        worktreePath={worktreePath} projectPath={projectPath} agentId={agent.id} disabled={isRunning}
        refreshKey={refreshKey} pathLabel={mcpPathLabel} hideTitle={pageMode}
        onDirtyChange={sectionCallbacks.mcpDirty} onRegisterSave={sectionCallbacks.mcpRegister} onCountChange={sectionCallbacks.mcpCount}
      /> : <McpJsonSection
        worktreePath={worktreePath}
        projectPath={projectPath}
        agentId={agent.id}
        disabled={isRunning}
        refreshKey={refreshKey}
        pathLabel={mcpPathLabel}
        hideTitle={pageMode}
        onDirtyChange={sectionCallbacks.mcpDirty}
        onRegisterSave={sectionCallbacks.mcpRegister}
        onCountChange={sectionCallbacks.mcpCount}
      />}
      <LaunchWrapperSection wrapper={wrapper} disabled={isRunning} />
    </>
  );

  const permissionsEditor = (
    <PermissionsPage supported={conventions?.permissionRules !== false} permissions={permissions} disabled={isRunning} />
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
  const canOrchestrate = !agent.parentAgentId && !isRemoteProjectId(agent.projectId);
  const helpersSettings = showHelpers || (isManagedAgent && canOrchestrate) ? (
    <AgentHelpersSettings
      agent={agent}
      projectPath={projectPath}
      helperDefaults={isManagedAgent && projectPath ? <ManagedHelperTemplateField projectPath={projectPath} agentId={agent.id} /> : undefined}
    />
  ) : null;
  // A managed agent's Settings (#2895): everything that isn't a part, in one place.
  const managedSettings = isManagedAgent && projectPath ? (
    <>
      {runtimeFields}
      <SectionHeading title="Sleep" />
      <ManagedIdleSleepField projectPath={projectPath} agentId={agent.id} />
      {helpersSettings}
    </>
  ) : null;

  // Clubhouse permissions (#2971): every local durable agent, managed or not. Each row saves on its own.
  const showGrants = !hiddenPages.includes('grants');
  const grantsSettings = showGrants ? <AgentGrantsSettings agent={agent} projectPath={projectPath} refreshKey={refreshKey} /> : null;
  const grantsSection = grantsSettings && (
    <div id="agent-settings-section-grants" data-testid="agent-settings-section-grants">
      <SectionHeading title="Clubhouse permissions" />
      {grantsSettings}
    </div>
  );

  // ── Page content ───────────────────────────────────────────────

  // Actions (#2954): on this machine only.
  const actionsPage = hiddenPages.includes('actions') ? null : <AgentActionsPage agentId={agent.id} agentName={agent.name} projectId={agent.projectId} />;
  const actionsSection = actionsPage && (
    <div id="agent-settings-section-actions" data-testid="agent-settings-section-actions">
      <SectionHeading title="Actions" sub={`Actions that involve ${agent.name}`} />
      {actionsPage}
    </div>
  );

  let body: React.ReactNode;
  if (pageMode) {
    const sub: Record<AgentSettingsPage, React.ReactNode> = {
      general: `How ${agent.name} looks and what it runs on`,
      instructions: <><span className="font-mono">{instructionsFileLabel}</span> in the agent worktree</>,
      skills: undefined,
      mcp: undefined,
      permissions: <span className="font-mono">{permissionsPathLabel}</span>,
      settings: <>Instructions don't grant access. These settings do.{isRunning ? <span className="ml-2 text-ctp-overlay1">· Changes apply when it restarts</span> : null}</>,
      grants: undefined,
      helpers: `How ${agent.name} starts, runs and deletes helper agents. The same switches are in its Orchestration card beside the chat.`,
      quick: `Defaults for desktop quick runs with ${agent.name} as parent`,
      actions: `Actions that involve ${agent.name}`,
      preview: `What ${agent.name} gets at its next start`,
    };
    const builderNote = isRunning ? <span className="ml-2 text-ctp-overlay1">· Changes apply when the next session starts</span> : null;
    if (isManagedAgent && builderAgent) {
      sub.instructions = <>In the order {agent.name} reads them{builderNote}</>;
      sub.skills = <>Copied into {agent.name}'s folder at its next start{builderNote}</>;
      sub.mcp = <>Sign-in comes from your environment{builderNote}</>;
    }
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
      content.instructions = <ManagedBuilder target={builderTarget} tab="instructions" />;
      content.skills = <ManagedBuilder target={builderTarget} tab="skills" />;
      content.mcp = <ManagedBuilder target={builderTarget} tab="mcp" />;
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
    // Classic shell, managed agent: Clubhouse writes its instructions, skills and
    // MCP files at every start, so the builder takes the place of the file editors.
    const builderNote = isRunning ? 'Changes apply when the next session starts' : undefined;
    body = (
      <>
        <div id="agent-settings-section-settings" data-testid="agent-settings-section-settings">
          {managedSettings}
        </div>
        <div id="agent-settings-section-skills" data-testid="agent-settings-section-skills">
          <SectionHeading title="Skills" sub={builderNote ?? `Copied into ${agent.name}'s folder at its next start`} />
          <ManagedBuilder target={builderTarget} tab="skills" />
        </div>
        <div id="agent-settings-section-instructions" data-testid="agent-settings-section-instructions">
          <SectionHeading title="Instructions" sub={builderNote ?? `In the order ${agent.name} reads them`} />
          <ManagedBuilder target={builderTarget} tab="instructions" />
        </div>
        <div id="agent-settings-section-mcp" data-testid="agent-settings-section-mcp">
          <SectionHeading title="MCP servers" sub={builderNote ?? 'Sign-in comes from your environment'} />
          <ManagedBuilder target={builderTarget} tab="mcp" />
        </div>
        {general}
        {grantsSection}
        <div id="agent-settings-section-preview" data-testid="agent-settings-section-preview">
          <SectionHeading title="Preview" sub={`What ${agent.name} gets at its next start`} />
          <PreviewPane agent={builderAgent} />
        </div>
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
        <SectionHeading title="Instructions" sub={<span className="font-mono">{instructionsFileLabel}</span>} />
        {instructionsEditor}
        {mcpSections}
        {grantsSection}
        <SectionHeading title="Allow and deny rules" sub={<span className="font-mono">{permissionsPathLabel}</span>} />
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
      {/* The classic shell has no breadcrumb, so it keeps a slim header to name the agent and go back. */}
      {!pageMode && (
        <div className="h-10 flex items-center gap-2.5 px-4 border-b border-surface-0 flex-shrink-0">
          <button
            type="button"
            onClick={requestCloseAgentSettings}
            className="w-7 h-7 -ml-1.5 rounded-md flex items-center justify-center text-ctp-subtext0 hover:bg-surface-0 hover:text-ctp-text cursor-pointer"
            title="Back"
            aria-label="Back"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M19 12H5" />
              <path d="M12 19l-7-7 7-7" />
            </svg>
          </button>
          <AgentAvatar agent={agent} size="2xs" iconUrl={identity.iconDataUrl} />
          <span className="text-[13px] font-medium text-ctp-text truncate">{agent.name}</span>
          <span className="text-xs text-ctp-overlay1">Settings</span>
          <div className="ml-auto">{reloadButton}</div>
        </div>
      )}

      <div className="@container flex-[2] min-h-0 overflow-y-auto">
        <div className={`${(!pageMode || page === 'instructions' || page === 'preview') ? 'max-w-[1200px]' : 'max-w-[720px]'} ${pageMode ? 'px-4 @min-[700px]:px-10 pt-7 pb-10' : 'px-6 pt-4 pb-10'}`}>
          {runningLine}
          {body}
          {(!pageMode || page === 'general') && <CliConfigScopesSection projectPath={projectPath} agentId={agent.id} refreshKey={refreshKey} />}
        </div>
      </div>

      {barItems.length > 0 && (
        <div
          data-testid="agent-settings-save-bar"
          className={`h-12 flex-shrink-0 flex items-center gap-2 pr-6 border-t border-surface-0 bg-ctp-mantle text-[13px] ${pageMode ? 'pl-10' : 'pl-6'}`}
        >
          <span className="w-2 h-2 rounded-full flex-shrink-0 bg-ctp-warning" aria-hidden="true" />
          <span className="text-ctp-text truncate">Unsaved changes to {joinNames(barItems.map((i) => i.name))}</span>
          <div className="ml-auto flex items-center gap-1.5">
            <Button kind="quiet" onClick={handleDiscard} disabled={saving}>
              Discard
            </Button>
            <Button kind="primary" onClick={handleSaveAll} disabled={saving || isRunning} title={stopFirst}>
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
      )}

      {/* Shell in worktree. In the new chrome the sidebar row opens it, so its row only shows while open. */}
      <div
        data-testid="agent-settings-shell"
        className={`flex flex-col border-t border-surface-0 ${shellOpen ? 'flex-[1] min-h-0' : ''} ${pageMode && !shellOpen ? 'hidden' : ''}`}
      >
        <button
          type="button"
          onClick={() => setShellOpen(!shellOpen)}
          aria-expanded={shellOpen}
          className="h-[30px] flex-shrink-0 w-full px-4 flex items-center gap-2 text-xs text-ctp-subtext1 hover:bg-surface-0 cursor-pointer"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="text-ctp-overlay1 flex-shrink-0">
            <path d="M4 17l6-6-6-6" /><path d="M12 19h8" />
          </svg>
          <span className="flex-shrink-0">Shell in worktree</span>
          <span className="font-mono text-ctp-overlay1 truncate">{relativeWorktree}</span>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
            className={`ml-auto flex-shrink-0 transition-transform ${shellOpen ? '' : 'rotate-180'}`}>
            <path d="M6 9l6 6 6-6" />
          </svg>
        </button>
        <div className={shellOpen ? 'flex-1 min-h-0' : 'h-0 overflow-hidden'}>
          {shellHasOpened && <UtilityTerminal agentId={agent.id} worktreePath={worktreePath} />}
        </div>
      </div>

      {identity.cropImageDataUrl && (
        <ImageCropDialog
          imageDataUrl={identity.cropImageDataUrl}
          maskShape="circle"
          onConfirm={identity.confirmCrop}
          onCancel={identity.cancelCrop}
        />
      )}

      {runtime.cliChangeDialog}
      <ConfirmDestructiveAction
        open={pendingLeave !== null}
        title="Leave with unsaved changes?"
        description={`Your changes to ${joinNames(dirtyPageNames.map((n) => (n.startsWith('MCP') ? n : n.toLowerCase())))} will be lost.`}
        confirmLabel="Leave"
        onCancel={() => setPendingLeave(null)}
        onConfirm={() => {
          const next = pendingLeave;
          setPendingLeave(null);
          closeAgentSettings();
          next?.();
        }}
      />

    </div>
  );
});

/** Sections that hold their own edits. */
type SectionKey = 'mcp' | 'skills';
/** Sections whose edits the save bar saves. */
type BarSectionKey = 'mcp';
const NO_SECTION_DIRTY: Record<SectionKey, boolean> = { mcp: false, skills: false };

interface BarItem {
  key: 'instructions' | 'mcp' | 'permissions' | 'quick';
  /** How the bar and its toast name it. */
  name: string;
  save: () => Promise<void>;
  discard: () => void;
}

/** "a", "a and b", "a, b and c". */
function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
