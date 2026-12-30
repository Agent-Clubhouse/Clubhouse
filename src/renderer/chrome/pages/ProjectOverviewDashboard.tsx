import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { artifactPanelTitle } from '../../../shared/agent-panel-mcp';
import { sortArtifactsByRecent } from '../../../shared/agent-artifact-ordering';
import type { AgentArtifactMetadata } from '../../../shared/agent-artifact-types';
import {
  overviewRelativeAge, sortOverviewByRecent,
  type OverviewChecks, type OverviewPullRequest, type OverviewPullRequests, type ProjectOverview,
} from '../../../shared/project-overview';
import type { Agent, AgentDetailedStatus, Project } from '../../../shared/types';
import { AgentAvatar } from '../../features/agents/AgentAvatar';
import { agentDot, StatusDot, statusText } from '../../features/agents/agent-status';
import { useAgentStatuses } from '../../features/agents/agent-status-store';
import { useAgentDetailsStore } from '../../features/agents/details/detailsStore';
import { effectiveOrchestratorOf } from '../../features/agents/effective-orchestrator';
import { formatModelLabel, getOrchestratorLabel } from '../../features/agents/orchestrator-colors';
import { openGroupProjectsForProject } from '../../features/group-projects/groupProjectsNav';
import { useAgentStore } from '../../stores/agentStore';
import { describeGrantRequests, grantRequestsByAgent, useGrantRequestStore } from '../../stores/grantRequestStore';
import { useHelperDisposeRequestStore } from '../../stores/helperDisposeRequestStore';
import { useHelperStartRequestStore } from '../../stores/helperStartRequestStore';
import { guarded } from '../../stores/navigationGuard';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { useQuickAgentStore } from '../../stores/quickAgentStore';
import { isRemoteProjectId, useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useUIStore } from '../../stores/uiStore';
import { DEFAULT_PANEL, panelScopeKey, useAgentPanelStore, type AgentPanelScope, type PanelTab } from '../agentPanelStore';
import { useChromeStore } from '../chromeStore';
import { needsAttentionKey, type NeedsAttentionItem } from '../sidebar/treeModel';
import { useEveryHostNeedsAttention, useLocalNeedsAttention } from '../sidebar/useNeedsAttention';
import { openNewAgent } from '../startPage';
import { reportChromeFeature } from '../telemetry';

const actionClass = 'rounded text-xs font-medium text-ctp-accent hover:underline focus-ring cursor-pointer disabled:opacity-60 disabled:cursor-default';
const rowClass = 'group flex w-full min-w-0 items-center gap-2.5 rounded-md px-2 py-2 text-left hover:bg-surface-0/60 focus-ring cursor-pointer';
const badgeClass = 'shrink-0 rounded-md bg-surface-0 px-1.5 py-0.5 text-xs font-medium text-ctp-text';
const listClass = '-mx-2 divide-y divide-surface-0/60';

function Card({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="min-w-0 rounded-xl border border-surface-0 bg-ctp-mantle p-4">
      <div className="mb-2 flex min-h-5 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h2 id={titleId} className="text-sm font-semibold text-ctp-text">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="py-2 text-xs text-ctp-subtext1">{children}</p>;
}

function Age({ value, now }: { value: string | number | undefined; now: number }) {
  if (value === undefined) return null;
  const date = new Date(value);
  const age = overviewRelativeAge(value, now);
  if (!age || !Number.isFinite(date.valueOf())) return null;
  return (
    <time dateTime={date.toISOString()} title={date.toLocaleString()} className="shrink-0 text-xs tabular-nums text-ctp-subtext1">
      {age}
    </time>
  );
}

function useProjectOverview(path: string, remote: boolean, refresh: number) {
  const [data, setData] = useState<ProjectOverview>();
  const [busy, setBusy] = useState(!remote);
  useEffect(() => {
    if (remote) return;
    let current = true;
    setBusy(true);
    void (async () => {
      try {
        const snapshot = await window.clubhouse.git.projectOverview(path, refresh > 0);
        if (current) setData(snapshot);
      } catch {
        // telemetry-exempt: overview IPC unavailability is shown inline and can be retried.
        if (current) setData((prior) => ({
          repository: prior?.repository ?? null, pullRequests: { status: 'unavailable', items: [] },
        }));
      } finally {
        if (current) setBusy(false);
      }
    })();
    return () => { current = false; };
  }, [path, remote, refresh]);
  return { data, busy };
}

function useProjectArtifacts(projectId: string, remote: boolean, refresh: number) {
  const [rows, setRows] = useState<AgentArtifactMetadata[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (remote) return;
    let current = true;
    void (async () => {
      try {
        const artifacts = await window.clubhouse.agentArtifact.list();
        if (!current) return;
        setRows(sortArtifactsByRecent(artifacts.filter((row) =>
          row.projectId === projectId && row.latestVersion > 0 && row.versions.includes(row.latestVersion),
        )).slice(0, 5));
        setFailed(false);
      } catch {
        // telemetry-exempt: list failure is shown inline without logging project or artifact metadata.
        if (current) setFailed(true);
      }
    })();
    return () => { current = false; };
  }, [projectId, remote, refresh]);
  return { rows, failed };
}

function NeedsYou({ projectId, agents, attention, openAgent }: {
  projectId: string;
  agents: Record<string, Agent>;
  attention: NeedsAttentionItem[];
  openAgent: (id: string, afterOpen?: () => void) => void;
}) {
  const requests = useGrantRequestStore((s) => s.requests);
  const grouped = useMemo(() => grantRequestsByAgent(requests), [requests]);
  const items: Array<{ key: string; name: string; message: string; action: string; onClick: () => void }> = [];
  const grantAgents = new Set<string>();
  for (const [id, grants] of Object.entries(grouped)) {
    const agent = agents[id];
    if (!agent || agent.projectId !== projectId) continue;
    grantAgents.add(id);
    items.push({
      key: `grant-${id}`, name: agent.name, message: describeGrantRequests(grants),
      action: 'Review', onClick: () => useGrantRequestStore.getState().review(id),
    });
  }
  for (const item of attention) {
    const { agent, reason, requestId, chatRequestId, requestSource, unlinkedQueueSource, runId } = item;
    if (agent.projectId !== projectId || reason === 'grant_request') continue;
    const hasReview = !!(requestId || chatRequestId || reason === 'start_request' || reason === 'dispose_request');
    // Give a grant review priority over an agent's status line. Distinct requests keep their own rows.
    if (grantAgents.has(agent.id) && !hasReview) continue;
    items.push({
      key: needsAttentionKey(item), name: agent.name, message: item.message,
      action: hasReview ? 'Review' : 'Open agent',
      onClick: () => openAgent(agent.id, () => {
        if (reason === 'dispose_request') {
          useHelperDisposeRequestStore.getState().review(agent.id);
        } else if (reason === 'start_request') {
          if (Object.values(useHelperStartRequestStore.getState().requests).some((request) => request.orchestratorId === agent.id)) {
            useAgentDetailsStore.getState().reveal({ agentId: agent.id, card: 'helpers' });
          }
        } else if ((reason === 'permission' || reason === 'question') && (requestId || chatRequestId)) {
          usePendingPermissionStore.getState().selectTarget({
            agentId: agent.id, kind: reason === 'question' ? 'question' : 'permission',
            runId, source: requestSource ?? (chatRequestId ? 'chat' : 'queue'), requestId, chatRequestId, unlinkedQueueSource,
          });
        }
      }),
    });
  }

  const titleId = useId();
  if (!items.length) return null;
  return (
    <section aria-labelledby={titleId} className="flex flex-wrap items-start gap-x-4 gap-y-1 rounded-xl border border-surface-1 bg-ctp-mantle px-4 py-2">
      <h2 id={titleId} className="flex items-center gap-2 py-2 text-sm font-semibold whitespace-nowrap text-ctp-text">
        <span aria-hidden="true" className="size-2 rounded-full bg-ctp-warning" />
        Needs you
      </h2>
      <ul className="min-w-0 flex-1 basis-52">
        {items.map(({ key, name, message, action, onClick }) => (
          <li key={key}>
            <button type="button" className={rowClass} onClick={onClick}>
              <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="min-w-0 truncate text-sm font-medium text-ctp-text" title={name}>{name}</span>
                <span className="min-w-0 break-words text-xs text-ctp-subtext1">{message}</span>
              </span>
              <span className="shrink-0 text-xs font-medium text-ctp-accent group-hover:underline">{action}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function AgentRow({ agent, project, detailed, now, openAgent }: {
  agent: Agent;
  project: Project;
  detailed?: AgentDetailedStatus;
  now: number;
  openAgent: (id: string) => void;
}) {
  const known = useOrchestratorStore((s) => s.allOrchestrators);
  const spawnedAt = useAgentStore((s) => s.agentSpawnedAt[agent.id]);
  const provider = getOrchestratorLabel(effectiveOrchestratorOf(agent, project, known), known);
  const engine = `${provider} · ${formatModelLabel(agent.model)}`;
  const dot = agentDot(agent, detailed);
  return (
    <li>
      <button type="button" onClick={() => openAgent(agent.id)} className={rowClass}>
        <AgentAvatar agent={agent} size="xs" />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <StatusDot dot={dot} />
            <span className="min-w-0 truncate text-sm font-medium text-ctp-text" title={agent.name}>{agent.name}</span>
            <span className="max-w-full truncate rounded-md bg-surface-0 px-1.5 py-0.5 text-[11px] text-ctp-text" title={engine}>{engine}</span>
          </span>
          <span className="mt-0.5 block truncate text-xs text-ctp-subtext1" title={agent.errorMessage || statusText(agent, detailed, dot)}>
            {agent.branch && <><span className="font-mono">{agent.branch}</span> · </>}
            {agent.errorMessage || statusText(agent, detailed, dot)}
          </span>
        </span>
        <Age value={agent.status === 'sleeping' ? agent.lastSleep?.at : detailed?.timestamp ?? spawnedAt} now={now} />
      </button>
    </li>
  );
}

function AgentsInFlight({ project, agents, detailed, now, openAgent, loading }: {
  project: Project;
  agents: Record<string, Agent>;
  detailed: Record<string, AgentDetailedStatus>;
  now: number;
  openAgent: (id: string) => void;
  loading: boolean;
}) {
  const projectAgents = Object.values(agents).filter((agent) => agent.projectId === project.id);
  const active = sortOverviewByRecent(projectAgents.filter((agent) => agent.status !== 'sleeping'), (agent) => detailed[agent.id]?.timestamp);
  const sleeping = projectAgents.filter((agent) => agent.kind === 'durable' && agent.status === 'sleeping')
    .sort((a, b) => a.name.localeCompare(b.name));
  const renderAgent = (agent: Agent) =>
    <AgentRow key={agent.id} agent={agent} project={project} detailed={detailed[agent.id]} now={now} openAgent={openAgent} />;

  return (
    <Card title="Agents in flight" action={
      <button type="button" className={actionClass} onClick={() => { openNewAgent('durable', project.id); reportChromeFeature('new_agent_open'); }}>
        New durable agent…
      </button>
    }>
      {active.length > 0 ? <ul className={listClass}>{active.map(renderAgent)}</ul> : (
        <Note>{loading ? 'Loading agents…' : sleeping.length ? 'No agents in flight.' : 'No agents in this project yet.'}</Note>
      )}
      {sleeping.length > 0 && (
        <details className="mt-1 border-t border-surface-0 pt-1">
          <summary className="rounded px-1 py-1.5 text-xs font-medium text-ctp-subtext1 hover:text-ctp-text focus-ring cursor-pointer">
            {sleeping.length} sleeping
          </summary>
          <ul className={listClass}>{sleeping.map(renderAgent)}</ul>
        </details>
      )}
    </Card>
  );
}

const PR_LABELS = { open: 'Open', draft: 'Draft', merged: 'Merged' };
const CHECK_LABELS: Record<OverviewChecks, string> = { passing: 'Checks passing', failing: 'Checks failing', pending: 'Checks pending' };
const CHECK_COLORS: Record<OverviewChecks, string> = { passing: 'bg-ctp-success', failing: 'bg-ctp-error', pending: 'bg-ctp-warning' };

function RecentPullRequests({ project, feed, busy, remote, now, refresh }: {
  project: Project;
  feed?: OverviewPullRequests;
  busy: boolean;
  remote: boolean;
  now: number;
  refresh: () => void;
}) {
  const [openError, setOpenError] = useState(false);
  const open = async (pr: OverviewPullRequest) => {
    setOpenError(false);
    try {
      const result = await window.clubhouse.git.openPullRequest(project.path, pr.url);
      if (!result.ok) setOpenError(true);
    } catch {
      // telemetry-exempt: the host controls which URLs can open; a refusal is shown inline.
      setOpenError(true);
    }
  };

  const action = !remote && (
    <button type="button" onClick={refresh} disabled={busy} className={actionClass}>
      {busy ? (feed ? 'Refreshing…' : 'Refresh') : feed?.status === 'unavailable' ? 'Retry' : 'Refresh'}
    </button>
  );
  let note: string | undefined;
  if (remote) note = 'Pull requests are available on the project’s host.';
  else if (!feed) note = 'Loading pull requests…';
  else if (feed.status === 'not_git_repo') note = 'This folder has no Git repository.';
  else if (feed.status === 'local_only') note = 'Local repository · no GitHub remote.';
  else if (feed.status === 'unavailable') note = 'Pull requests are currently unavailable.';
  else if (!feed.items.length) note = 'No recent pull requests.';

  return (
    <Card title="Recent pull requests" action={action}>
      {note && <Note>{note}</Note>}
      {openError && <p role="status" className="mb-1 text-xs text-ctp-error">Couldn’t open this pull request.</p>}
      {feed?.status === 'ready' && feed.items.length > 0 && (
        <ul className={listClass}>
          {feed.items.map((pr) => (
            <li key={pr.number}>
              <button type="button" className={rowClass} onClick={() => void open(pr)}>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-ctp-text" title={pr.title}>
                    <span className="mr-1 text-xs tabular-nums text-ctp-subtext1">#{pr.number}</span> {pr.title}
                  </span>
                  <span className="mt-0.5 flex items-center gap-2 text-xs text-ctp-subtext1">
                    <span className="truncate">{pr.author || 'Unknown author'}</span>
                    <span aria-hidden="true">·</span>
                    <Age value={pr.updatedAt} now={now} />
                  </span>
                </span>
                <span role="img" className={`size-2 shrink-0 rounded-full ${pr.checks ? CHECK_COLORS[pr.checks] : 'border border-ctp-overlay1'}`}
                  aria-label={pr.checks ? CHECK_LABELS[pr.checks] : 'No checks reported'}
                  title={pr.checks ? CHECK_LABELS[pr.checks] : 'No checks reported'} />
                <span className={badgeClass}>{PR_LABELS[pr.state]}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function RepositoryPulse({ project, data, remote, now, onOpenChanges }: {
  project: Project;
  data?: ProjectOverview;
  remote: boolean;
  now: number;
  onOpenChanges?: () => void;
}) {
  const repository = data?.repository;
  const tracking = [repository?.ahead ? `${repository.ahead} ahead` : '', repository?.behind ? `${repository.behind} behind` : ''].filter(Boolean).join(' · ');
  return (
    <Card title="Repository & branch">
      {repository ? (
        <>
          <div className="mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
            <span className="min-w-0 break-all font-mono font-medium text-ctp-text">{repository.branch || 'Detached HEAD'}</span>
            {repository.defaultBranch && (
              <span className="min-w-0 break-all text-ctp-subtext1">
                {repository.defaultBranch === repository.branch ? 'Default branch' : `Default: ${repository.defaultBranch}`}
              </span>
            )}
            {repository.dirty !== undefined && <span className={badgeClass}>{repository.dirty ? 'Uncommitted changes' : 'Clean'}</span>}
            {tracking && <span className="text-ctp-subtext1">{tracking}</span>}
          </div>
          {repository.commits.length > 0 ? (
            <ul className="divide-y divide-surface-0/60 border-t border-surface-0" aria-label="Recent commits">
              {repository.commits.map(({ sha, subject, committedAt }) => (
                <li key={sha} className="flex min-w-0 items-baseline gap-2 py-1.5 text-xs">
                  <code className="shrink-0 text-ctp-subtext1">{sha}</code>
                  <span className="min-w-0 flex-1 truncate text-ctp-text" title={subject}>{subject || 'Untitled commit'}</span>
                  <Age value={committedAt} now={now} />
                </li>
              ))}
            </ul>
          ) : <Note>No recent commits.</Note>}
        </>
      ) : (
        <Note>{remote ? 'Repository details are available on the project’s host.'
          : !data ? 'Loading repository…'
          : data.pullRequests.status === 'not_git_repo' ? 'This folder has no Git repository.' : 'Repository details are unavailable.'}</Note>
      )}
      <nav aria-label="Project shortcuts" className="mt-2 flex flex-wrap gap-x-4 gap-y-2 border-t border-surface-0 pt-2.5">
        {onOpenChanges && <button type="button" onClick={onOpenChanges} className={actionClass}>Changes</button>}
        <button type="button" data-testid="start-page-settings" onClick={() => useUIStore.getState().openProjectSettings(project.id)} className={actionClass}>
          Project settings
        </button>
        <button type="button" data-testid="start-page-group-projects" onClick={() => openGroupProjectsForProject(project.id)} className={actionClass}>
          Group projects
        </button>
      </nav>
    </Card>
  );
}

function openArtifactPanel(row: AgentArtifactMetadata) {
  const scope: AgentPanelScope = { hostId: 'local', projectId: row.projectId, agentId: row.agentId };
  const store = useAgentPanelStore.getState();
  const panel = store.panels[panelScopeKey(scope)] ?? DEFAULT_PANEL;
  const existing = panel.innerTabs.artifacts?.tabs ?? [];
  const target = existing.find((tab) => (tab.artifactId ?? tab.id) === row.artifactId);
  const activeTab = target?.id ?? row.artifactId;
  const tab: PanelTab = {
    ...target, id: activeTab, title: artifactPanelTitle(row.title),
    artifactId: row.artifactId, version: row.latestVersion, pendingVersion: undefined, changed: false,
  };
  const tabs = target ? existing.map((item) => item.id === activeTab ? tab : item) : [...existing, tab];
  store.update(scope, {
    open: true, surface: 'artifacts',
    innerTabs: { ...panel.innerTabs, artifacts: { tabs, activeTab } },
    changed: { ...panel.changed, artifacts: tabs.some((item) => item.changed) },
  });
}

function RecentArtifacts({ artifacts, agents, remote, now, openAgent }: {
  artifacts: ReturnType<typeof useProjectArtifacts>;
  agents: Record<string, Agent>;
  remote: boolean;
  now: number;
  openAgent: (id: string, afterOpen?: () => void) => void;
}) {
  const { rows, failed } = artifacts;
  return (
    <Card title="Recent project artifacts">
      {remote ? <Note>Artifacts are available on the project’s host.</Note>
        : failed ? <Note>Project artifacts are currently unavailable.</Note>
        : !rows ? <Note>Loading artifacts…</Note>
        : !rows.length ? <Note>No sealed artifacts in this project yet.</Note>
        : <ul className={listClass}>
          {rows.map((row) => {
            const owner = agents[row.agentId];
            const title = artifactPanelTitle(row.title);
            const updatedAt = row.versionDetails?.find((version) => version.version === row.latestVersion)?.createdAt;
            return (
              <li key={row.artifactId}>
                <button type="button" className={`${rowClass} disabled:cursor-default disabled:hover:bg-transparent`} disabled={owner?.projectId !== row.projectId}
                  onClick={() => openAgent(row.agentId, () => openArtifactPanel(row))}>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-ctp-text" title={title}>{title}</span>
                    <span className="block truncate text-xs text-ctp-subtext1">{owner?.name || 'Agent unavailable'}</span>
                  </span>
                  <span className={badgeClass}>v{row.latestVersion}</span>
                  <Age value={updatedAt} now={now} />
                </button>
              </li>
            );
          })}
        </ul>}
    </Card>
  );
}

interface DashboardProps { project: Project; onOpenChanges?: () => void }

export function ProjectOverviewDashboard(props: DashboardProps) {
  // A project switch retires its reads and resets its disclosure and refresh state.
  return <ScopedDashboard key={JSON.stringify([props.project.id, props.project.path])} {...props} />;
}

function ScopedDashboard({ project, onOpenChanges }: DashboardProps) {
  const remote = isRemoteProjectId(project.id);
  const agents = useAgentStore((s) => s.agents);
  const loading = useAgentStore((s) => s.loadingAgentLists[project.id]);
  const remoteAgents = useRemoteProjectStore((s) => s.remoteAgents);
  const localDetailed = useAgentStatuses();
  const remoteDetailed = useRemoteProjectStore((s) => s.remoteAgentDetailedStatus);
  const localProjectIds = useMemo(() => new Set(remote ? [] : [project.id]), [project.id, remote]);
  const attention = useEveryHostNeedsAttention(useLocalNeedsAttention(agents, localDetailed, localProjectIds, null));
  const records = remote ? remoteAgents : agents;
  const detailed = remote ? remoteDetailed : localDetailed;
  const [refresh, setRefresh] = useState(0);
  const { data, busy } = useProjectOverview(project.path, remote, refresh);
  const artifacts = useProjectArtifacts(project.id, remote, refresh);
  const now = Date.now();
  const openAgent = (id: string, afterOpen?: () => void) => guarded(() => {
    useQuickAgentStore.getState().selectCompleted(null);
    useAgentStore.getState().setActiveAgent(id, project.id);
    useChromeStore.getState().setProjectScope(null);
    afterOpen?.();
  });

  return (
    <div className="@container flex min-w-0 flex-col gap-3.5" data-testid="project-overview-dashboard">
      <NeedsYou projectId={project.id} agents={agents} attention={attention} openAgent={openAgent} />
      <div className="grid min-w-0 gap-3.5 @min-[640px]:grid-cols-2">
        <AgentsInFlight project={project} agents={records} detailed={detailed} now={now} openAgent={openAgent} loading={!!loading} />
        <RecentPullRequests project={project} feed={data?.pullRequests} busy={busy} remote={remote} now={now} refresh={() => setRefresh((tick) => tick + 1)} />
        <RepositoryPulse project={project} data={data} remote={remote} now={now} onOpenChanges={onOpenChanges} />
        <RecentArtifacts artifacts={artifacts} agents={records} remote={remote} now={now} openAgent={openAgent} />
      </div>
    </div>
  );
}
