import { isRemoteProjectId, parseNamespacedId } from '../../../stores/remoteProjectStore';

type Git = typeof window.clubhouse.git;
type Scoped<K extends keyof Git> = Git[K] extends (cwd: string, ...args: infer A) => infer R ? (...args: A) => R : never;
type ReviewGit = { [K in 'info' | 'branchChanges' | 'branchLog' | 'pullRequestInfo' | 'stage' | 'unstage' | 'stageAll' | 'commit' | 'pushBranch' | 'openPullRequest' | 'showCommit' | 'branchFilePatch' | 'diff' | 'commitDiff' | 'discard' | 'diffNumstat' | 'headSha']: Scoped<K> };

export interface ReviewGitOptions {
  diffPathScope?: 'repo' | 'cwd';
}

/** Captures the host and selection at creation, including for delayed operations. */
export function createReviewGit(cwd: string, projectId?: string, agentId?: string, options?: ReviewGitOptions): ReviewGit {
  const operations = { info: 'info', branchChanges: 'branch-changes', branchLog: 'branch-log', pullRequestInfo: 'pull-request-info', stage: 'stage', unstage: 'unstage', stageAll: 'stage-all', commit: 'commit', pushBranch: 'push-branch', openPullRequest: 'open-pull-request', showCommit: 'show-commit', branchFilePatch: 'branch-file-patch', diff: 'diff', commitDiff: 'commit-diff', discard: 'discard', diffNumstat: 'diff-numstat', headSha: 'head-sha' } as const;
  const project = projectId && isRemoteProjectId(projectId) ? parseNamespacedId(projectId) : null;
  if (projectId && isRemoteProjectId(projectId) && (!project || !project.satelliteId || !project.agentId || project.agentId.includes('||'))) throw new Error('Invalid remote Git project');
  const agent = agentId ? parseNamespacedId(agentId) : null;
  if (project && agentId && (!agent || !agent.agentId || agent.agentId.includes('||') || agent.satelliteId !== project.satelliteId)) throw new Error('Git target belongs to another host');
  const diffPathScope = options?.diffPathScope;
  const params = (key: keyof ReviewGit, a: unknown[]): Record<string, unknown> => {
    switch (key) {
      case 'branchChanges': return { base: a[0], counts: a[1] };
      case 'branchLog': return { base: a[0] };
      case 'stage': case 'unstage': return { path: a[0] };
      case 'discard': return { path: a[0], isUntracked: a[1] };
      case 'commit': return { message: a[0] };
      case 'openPullRequest': return { url: a[0] };
      case 'showCommit': return { hash: a[0] };
      case 'branchFilePatch': return { file: a[0], base: a[1] };
      case 'diff': return { file: a[0], staged: a[1], base: a[2], ...(diffPathScope && { pathScope: diffPathScope }) };
      case 'diffNumstat': return { base: a[0] };
      case 'commitDiff': return { hash: a[0], file: a[1] };
      default: return {};
    }
  };
  return Object.fromEntries(Object.entries(operations).map(([key, operation]) => [key, (...args: unknown[]) => {
    if (!project) {
      return key === 'diff' && diffPathScope && args[2] === undefined
        ? (window.clubhouse.git.diff as (...a: unknown[]) => unknown)(cwd, args[0], args[1], undefined, diffPathScope)
        : (window.clubhouse.git[key as keyof ReviewGit] as (...a: unknown[]) => unknown)(cwd, ...args);
    }
    const req = window.clubhouse.annexClient.gitOperation(project.satelliteId, project.agentId, { operation, ...(agent && { agentId: agent.agentId, expectedWorktreePath: cwd }), ...params(key as keyof ReviewGit, args) });
    if (key === 'diffNumstat') {
      return req.then((res) => {
        if (Array.isArray(res)) return res;
        if (res && typeof res === 'object' && Array.isArray((res as { entries?: unknown }).entries)) {
          return (res as { entries: unknown[] }).entries;
        }
        return [];
      });
    }
    return req;
  }])) as ReviewGit;
}
