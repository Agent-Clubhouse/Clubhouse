import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Agent } from '../../../../shared/types';
import type { BranchChanges } from '../../../../shared/git-branch';
import { isRemoteProjectId } from '../../../stores/remoteProjectStore';
import { createReviewGit } from './review-git';
import { useProjectStore } from '../../../stores/projectStore';
import { agentCwd, useBranchChanges } from '../details/AgentDetails';
import { useAgentDetailsStore } from '../details/detailsStore';
import type { ReviewView } from '../pane/AgentPaneToolbar';

/**
 * An agent pane's branch against main, shared by its Agent details and its
 * Changes review, and whether the review is showing (#2032). With `enabled`
 * false (popouts, canvas cards) it reads nothing and offers no review.
 */
export function useAgentReview(agent: Agent, refreshKey: unknown, enabled = true): {
  cwd: string | undefined;
  branch: BranchChanges | null;
  reload: () => void;
  active: boolean;
  open: () => void;
  /** The toolbar's Changes button; absent where there's no folder to review. */
  view: ReviewView | undefined;
} {
  const projectPath = useProjectStore((s) => s.projects.find((p) => p.id === agent.projectId)?.path);
  const remote = isRemoteProjectId(agent.projectId);
  const cwd = enabled ? remote ? agent.worktreePath : agentCwd(agent, projectPath) : undefined;
  const [tick, setTick] = useState(0);
  const localBranch = useBranchChanges(remote ? undefined : cwd, `${String(refreshKey)}:${tick}`);
  const [remoteBranch, setRemoteBranch] = useState<{ key: string; branch: BranchChanges } | null>(null);
  const targetKey = `${agent.id}:${cwd}`;
  useEffect(() => {
    if (!remote || !cwd) return;
    let active = true;
    createReviewGit(cwd, agent.projectId, agent.id).branchChanges().then(
      (branch) => { if (active) setRemoteBranch({ key: targetKey, branch }); },
      () => { if (active) setRemoteBranch(null); },
    );
    return () => { active = false; };
  }, [remote, cwd, agent.projectId, agent.id, targetKey, refreshKey, tick]);
  const branch = remote ? remoteBranch?.key === targetKey ? remoteBranch.branch : null : localBranch;
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const active = useAgentDetailsStore((s) => !!s.review[agent.id]) && !!cwd;
  const setReview = useAgentDetailsStore((s) => s.setReview);
  const open = useCallback(() => setReview(agent.id, true), [setReview, agent.id]);
  const close = useCallback(() => setReview(agent.id, false), [setReview, agent.id]);
  const count = branch?.files.length;
  const view = useMemo<ReviewView | undefined>(
    () => (cwd ? { active, count, onOpen: open, onClose: close } : undefined),
    [cwd, active, count, open, close],
  );
  return { cwd, branch, reload, active, open, view };
}
