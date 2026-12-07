/** The General, Runtime, MCP and managed Settings pages with the parts that read for themselves put in. */
import type { ReactNode } from 'react';
import type { Agent } from '../../../../shared/types';
import { isDispatcherAgent, useDispatcherStore } from '../../dispatcher/dispatcherStore';
import { legacyUse } from '../../managed/legacy';
import { ManagedEffortField, ManagedIdleSleepField } from '../../managed/ManagedAgentSettingsFields';
import { ManagedGeneralSection } from '../../managed/ManagedGeneralSection';
import { isRemoteProjectId } from '../../../stores/remoteProjectStore';
import { SectionHeading } from '../agentSettingsUi';
import { CodexMcpSection } from '../CodexMcpSection';
import { HandshakeRetry } from '../HandshakeRetry';
import { McpJsonSection } from '../McpJsonSection';
import { GeneralPage } from './GeneralPage';
import { LaunchWrapperSection } from './LaunchWrapperSection';
import { AutoRoutingSection } from './AutoRoutingSection';
import { RuntimeFields, type RuntimeSession } from './RuntimeFields';
import type { AgentCli } from './useAgentCli';
import type { AgentIdentitySettings } from './useAgentIdentity';
import type { LaunchWrapperSettings } from './useLaunchWrapper';
import type { ManagedSetupSettings } from './useManagedSetup';
import type { RuntimeSettings } from './useRuntimeSettings';
import type { SaveBarState } from './useSaveBar';

export function AgentRuntimeFields({ agent, projectPath, cli, runtime, managed, session }: {
  agent: Agent;
  projectPath: string | undefined;
  cli: AgentCli;
  runtime: RuntimeSettings;
  managed: boolean;
  session: RuntimeSession | undefined;
}) {
  const remote = isRemoteProjectId(agent.projectId);
  const showAutoRouting = !remote && !!projectPath && !isDispatcherAgent(agent) && !agent.parentAgentId;
  return (
    <>
      <RuntimeFields
        runtime={runtime}
        cli={cli}
        isRunning={agent.status === 'running'}
        managed={managed}
        remote={remote}
        session={session}
        effortField={managed && projectPath
          ? <ManagedEffortField projectPath={projectPath} agentId={agent.id} orchestrator={cli.id} model={runtime.savedModel} />
          : null}
        handshakeRetry={runtime.viewOffered && projectPath && !remote
          ? <HandshakeRetry projectPath={projectPath} agentId={agent.id} provider={cli.id} runtime={runtime.view} />
          : null}
      />
      {showAutoRouting && (
        <AutoRoutingSection
          config={runtime.autoRouting}
          readState={runtime.autoRoutingRead}
          onReadAgain={runtime.reloadAutoRouting}
          lastSwitch={runtime.lastAutoSwitch}
          onUpdate={runtime.saveAutoRouting}
          currentProvider={cli.id}
          providerOptions={cli.options}
        />
      )}
    </>
  );
}

export function AgentGeneralPage({ agent, projectPath, identity, managed, persona, runtimeFields, pageMode }: {
  agent: Agent;
  projectPath: string | undefined;
  identity: AgentIdentitySettings;
  managed: ManagedSetupSettings;
  /** The persona an unmanaged agent that couldn't switch still names. */
  persona: string;
  /** For an agent that keeps its Runtime fields on General. */
  runtimeFields: ReactNode;
  pageMode: boolean;
}) {
  const isDispatcher = useDispatcherStore(() => isDispatcherAgent(agent));
  const isRunning = agent.status === 'running';
  return (
    <GeneralPage
      agent={agent}
      identity={identity}
      disabled={isRunning}
      runtime={!managed.isManaged && runtimeFields}
      managedSection={projectPath && !isRemoteProjectId(agent.projectId) ? (
        <ManagedGeneralSection
          projectPath={projectPath}
          agentId={agent.id}
          agentName={agent.name}
          setup={managed.setup}
          clubhouseFeatures={managed.clubhouseFeatures}
          onClubhouseFeaturesChange={managed.setClubhouseFeatures}
          isRunning={isRunning}
          legacy={isDispatcher ? null : legacyUse({ managed: managed.setup ?? undefined, persona })}
        />
      ) : null}
      sharedFilesNote={!managed.isManaged && !pageMode}
    />
  );
}

export function AgentMcpPage({ agent, projectPath, worktreePath, codex, refreshKey, pathLabel, hideTitle, sections, wrapper }: {
  agent: Agent;
  projectPath: string | undefined;
  worktreePath: string;
  /** The agent runs on Codex, which keeps its servers its own way. */
  codex: boolean;
  refreshKey: number;
  pathLabel: string;
  hideTitle: boolean;
  sections: SaveBarState['sections'];
  wrapper: LaunchWrapperSettings;
}) {
  const isRunning = agent.status === 'running';
  const Editor = codex ? CodexMcpSection : McpJsonSection;
  return (
    <>
      <Editor
        worktreePath={worktreePath}
        projectPath={projectPath}
        agentId={agent.id}
        disabled={isRunning}
        refreshKey={refreshKey}
        pathLabel={pathLabel}
        hideTitle={hideTitle}
        onDirtyChange={sections.mcpDirty}
        onRegisterSave={sections.mcpRegister}
        onCountChange={sections.mcpCount}
      />
      <LaunchWrapperSection wrapper={wrapper} disabled={isRunning} />
    </>
  );
}

/** A managed agent's Settings (#2895): everything that isn't a part, in one place. */
export function AgentManagedSettings({ agentId, projectPath, runtimeFields, helpers }: {
  agentId: string;
  projectPath: string;
  runtimeFields: ReactNode;
  helpers: ReactNode;
}) {
  return (
    <>
      {runtimeFields}
      <SectionHeading title="Sleep" />
      <ManagedIdleSleepField projectPath={projectPath} agentId={agentId} />
      {helpers}
    </>
  );
}
