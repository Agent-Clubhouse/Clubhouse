/**
 * The project root's Changes view (#2032, "Git, rethought"), next to the
 * start page: the root's own uncommitted files, and every agent branch
 * against main with the files two agents both touch flagged. Review opens
 * that agent's Changes review.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Agent, Project } from '../../../shared/types';
import type { BranchChanges } from '../../../shared/git-branch';
import { useAgentStore } from '../../stores/agentStore';
import { useUIStore } from '../../stores/uiStore';
import { createReviewGit } from '../../features/agents/review/review-git';
import { useRemoteProjectStore, isRemoteProjectId } from '../../stores/remoteProjectStore';
import { AgentAvatar } from '../../features/agents/AgentAvatar';
import { agentDot, isMidTurn, StatusDot } from '../../features/agents/agent-status';
import { useAgentStatuses } from '../../features/agents/agent-status-store';
import { useAgentDetailsStore } from '../../features/agents/details/detailsStore';
import { ChangesReview } from '../../features/agents/review/LazyChangesReview';
import { Button } from '../../components/Button';
import { useBranchChanges } from '../../features/agents/details/agentDetailsHelpers';

/** Agents with their own worktree: the ones that have a branch to compare. */
function useBranchAgents(projectId: string): Agent[] {
  const agents = useAgentStore((s) => s.agents);
  const remoteAgents = useRemoteProjectStore((s) => s.remoteAgents);
  return useMemo(
    () => Object.values(isRemoteProjectId(projectId) ? remoteAgents : agents).filter((a) => a.projectId === projectId && a.kind === 'durable' && !!a.worktreePath).sort((a, b) => a.name.localeCompare(b.name)),
    [agents, remoteAgents, projectId],
  );
}

/** Branches read at once, so a project with many agents doesn't start a burst of git. */
export const BRANCH_READ_CONCURRENCY = 3;

/** Run `jobs` with at most `limit` in flight. */
export async function runLimited(jobs: Array<() => Promise<void>>, limit = BRANCH_READ_CONCURRENCY): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) await jobs[next++]();
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
}

/** Changes whenever one of these agents finishes a turn (or starts, stops or errors), so the branches are re-read then. */
function useTurnKey(agents: Agent[]): string {
  const detailed = useAgentStore((s) => s.agentDetailedStatus);
  // The last finished turn per agent, kept while the next turn runs, so only a turn end moves the key.
  const lastDone = useRef<Record<string, number>>({});
  return agents.map((a) => {
    const d = detailed[a.id];
    // A finished turn is idle without the mid-turn "Thinking"; its timestamp moves on each turn end.
    if (d && d.state === 'idle' && !isMidTurn(d)) lastDone.current[a.id] = d.timestamp;
    return `${a.id}:${a.status}:${lastDone.current[a.id] ?? ''}`;
  }).join('|');
}

/** A branch as last read. `unread` says the read itself failed, which is not the same as "not a git repository". */
type BranchRead = BranchChanges & { unread?: true };

/**
 * Each agent's branch against main, re-read when `refreshKey` changes or an
 * agent's turn ends, at most BRANCH_READ_CONCURRENCY at a time. Agents that
 * are gone drop out, so their files no longer count as overlaps.
 */
function useAgentBranches(agents: Agent[], refreshKey: unknown): Record<string, BranchRead | null> {
  const [retained, setRetained] = useState<{ key: string; value: Record<string, BranchRead | null> }>({ key: '', value: {} });
  const key = JSON.stringify(agents.map((a) => [a.projectId, a.id, a.worktreePath]));
  const turnKey = useTurnKey(agents);
  useEffect(() => {
    const setById = (update: (s: Record<string, BranchRead | null>) => Record<string, BranchRead | null>) => setRetained((s) => ({ key, value: update(s.key === key ? s.value : {}) }));
    let cancelled = false;
    void runLimited(agents.filter((a) => a.worktreePath).map((a) => async () => {
      if (cancelled) return;
      try {
        const r = await createReviewGit(a.worktreePath!, a.projectId, a.id).branchChanges(undefined, true);
        if (!cancelled) setById((s) => ({ ...s, [a.id]: r }));
      } catch {
        // telemetry-exempt: that agent's row says its branch couldn't be read.
        if (!cancelled) setById((s) => ({ ...s, [a.id]: { available: false, files: [], unread: true } }));
      }
    }));
    return () => { cancelled = true; };
    // `agents` is keyed by `key`; re-reading on each new array would undo the throttle.
  }, [key, refreshKey, turnKey]);
  return retained.key === key ? retained.value : {};
}

/** For each agent, the other agents whose branches change a file it changes too. */
export function overlaps(branches: Record<string, BranchChanges | null>, names: Record<string, string>): Record<string, { path: string; others: string[] }[]> {
  const byPath = new Map<string, string[]>();
  for (const [id, b] of Object.entries(branches)) {
    for (const f of b?.files ?? []) byPath.set(f.path, [...(byPath.get(f.path) ?? []), id]);
  }
  const out: Record<string, { path: string; others: string[] }[]> = {};
  for (const [path, ids] of byPath) {
    if (ids.length < 2) continue;
    for (const id of ids) {
      (out[id] ??= []).push({ path, others: ids.filter((o) => o !== id).map((o) => names[o] ?? o) });
    }
  }
  return out;
}

function branchLine(b: BranchRead | null | undefined): string {
  if (!b) return 'Reading…';
  if (b.unread) return 'couldn’t read this branch';
  if (!b.available) return 'not a git repository';
  if (b.noBase) return 'no main branch to compare with';
  const parts: string[] = [];
  parts.push(b.ahead ? `${b.ahead} ahead` : 'nothing committed');
  if (b.uncommitted) parts.push(`${b.uncommitted} uncommitted`);
  return parts.join(' · ');
}

export function AgentBranches({ project, refreshKey }: { project: Project; refreshKey: unknown }) {
  const agents = useBranchAgents(project.id);
  const detailed = useAgentStatuses();
  const loadingAgents = useAgentStore((s) => !!s.loadingAgentLists[project.id]);
  const branches = useAgentBranches(agents, refreshKey);
  const names = useMemo(() => Object.fromEntries(agents.map((a) => [a.id, a.name])), [agents]);
  const shared = useMemo(() => overlaps(branches, names), [branches, names]);

  const review = (agent: Agent) => {
    useAgentDetailsStore.getState().setReview(agent.id, true);
    useAgentStore.getState().setActiveAgent(agent.id, project.id);
    useUIStore.getState().setExplorerTab('agents', project.id);
  };

  if (agents.length === 0) {
    return <p className="px-4 py-3 text-xs text-ctp-overlay1">{loadingAgents ? 'Loading agents…' : 'No agent here works in its own worktree, so there are no agent branches to compare.'}</p>;
  }
  return (
    <div className="flex flex-col py-1.5" data-testid="project-agent-branches">
      {agents.map((a) => {
        const b = branches[a.id];
        const clash = shared[a.id];
        const warning = clash?.length
          ? `${clash[0].path.split('/').pop()} also changed by ${clash[0].others.join(', ')}${clash.length > 1 ? ` and ${clash.length - 1} more` : ''}`
          : null;
        // Known, compared with main, and nothing in it: there is nothing for Review to open.
        const nothingToReview = !!b?.available && !b.noBase && b.files.length === 0 && !b.ahead && !b.uncommitted;
        return (
          <div key={a.id} className="flex flex-wrap items-center gap-x-2.5 min-h-[46px] px-4 mx-2 rounded-md hover:bg-surface-0" data-testid="project-agent-branch" data-agent-id={a.id}>
            <StatusDot dot={agentDot(a, detailed[a.id])} />
            <AgentAvatar agent={a} size="2xs" />
            <div className="min-w-[min(100%,180px)] flex-1 py-1.5">
              <div className="flex flex-wrap items-baseline gap-x-2.5 min-w-0 text-[13px]">
                <span className="max-w-full truncate font-medium text-ctp-text" title={a.name}>{a.name}</span>
                <span className="min-w-0 max-w-full font-mono text-[11.5px] text-ctp-overlay1 truncate" title={b?.branch ?? a.branch}>{b?.branch ?? a.branch ?? ''}</span>
              </div>
              <div className={`text-xs mt-0.5 break-words ${warning ? 'text-ctp-warning' : 'text-ctp-overlay1'}`} data-testid="project-agent-branch-note">
                {warning ?? branchLine(b)}
              </div>
            </div>
            <div className="ml-auto flex flex-wrap items-center justify-end gap-x-2.5 gap-y-1 max-w-full pb-1">
              {b?.available && (
                <span className="text-xs text-ctp-overlay1 text-right" data-testid="project-agent-branch-files">
                  {warning ? `${branchLine(b)} · ` : ''}{nothingToReview ? 'No changes' : `${b.files.length} ${b.files.length === 1 ? 'file' : 'files'}`}
                </span>
              )}
              <Button onClick={() => review(a)} disabled={nothingToReview} aria-label={`Review ${a.name}`}
                title={nothingToReview ? `${a.name}’s branch has no changes to review` : undefined} data-testid="project-agent-review">
                Review
              </Button>
            </div>
          </div>
        );
      })}
      <p className="px-6 pt-2.5 text-xs text-ctp-overlay1 leading-relaxed max-w-[560px]">Each agent works on its own branch in its own worktree. Review opens that agent&apos;s Changes view.</p>
    </div>
  );
}

/**
 * The project page in the new layout: a 32px bar that switches between the
 * start page (Overview) and the project's Changes.
 */
export function ProjectHome({ project, overview }: { project: Project; overview: (onOpenChanges: () => void) => ReactNode }) {
  const [view, setView] = useState<'overview' | 'changes'>('overview');
  useEffect(() => { setView('overview'); }, [project.id]);
  return (
    <div className="h-full flex flex-col min-h-0 bg-ctp-base">
      <div className="h-8 flex-shrink-0 flex items-center gap-2 pl-3.5 pr-1.5 border-b border-surface-0 text-xs text-ctp-overlay1" data-testid="project-page-bar">
        <span className="text-ctp-text truncate">{project.displayName || project.name}</span>
        <span className="truncate">project root</span>
        {(
          <span className="ml-auto inline-flex gap-0.5 p-0.5 rounded-[7px] bg-ctp-crust" role="radiogroup" aria-label="Project view">
            {(['overview', 'changes'] as const).map((v) => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={view === v}
                onClick={() => setView(v)}
                className={`h-[22px] px-[9px] rounded-[5px] text-xs ${view === v ? 'bg-surface-0 text-ctp-text' : 'text-ctp-subtext0 hover:text-ctp-text'}`}
                data-testid={`project-view-${v}`}
              >
                {v === 'overview' ? 'Overview' : 'Changes'}
              </button>
            ))}
          </span>
        )}
      </div>
      <div className="flex-1 min-h-0 flex flex-col">{view === 'changes' ? <ProjectChanges project={project} /> : overview(() => setView('changes'))}</div>
    </div>
  );
}

export function ProjectChanges({ project }: { project: Project }) {
  return <ScopedProjectChanges key={JSON.stringify([project.id, project.path])} project={project} />;
}
function ScopedProjectChanges({ project }: { project: Project }) {
  const [tick, setTick] = useState(0);
  // Re-read after a commit, stage or discard here, so the header stays right.
  const branch = useBranchChanges(isRemoteProjectId(project.id) ? undefined : project.path, tick);
  return (
    <ChangesReview
      agentName={project.displayName || project.name}
      projectId={project.id}
      cwd={project.path}
      branch={branch}
      onChanged={() => setTick((t) => t + 1)}
      refreshKey={tick}
      root={{ aside: <AgentBranches project={project} refreshKey={tick} /> }}
    />
  );
}
