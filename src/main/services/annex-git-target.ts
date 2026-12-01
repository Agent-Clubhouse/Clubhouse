import { realpath } from 'node:fs/promises';

export interface GitTargetSelection {
  agentId?: unknown;
  expectedWorktreePath?: unknown;
}

export class GitTargetError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

/** Resolve only host-owned registrations. The supplied path is a stale-selection guard, never authority. */
export async function resolveGitTarget(
  projectPath: string,
  selection: GitTargetSelection,
  agents: () => Promise<Array<{ id: string; worktreePath?: string | null }>>,
  worktrees: () => Promise<Array<{ path: string }>>,
): Promise<string> {
  if (selection.agentId === undefined && selection.expectedWorktreePath === undefined) return projectPath;
  if (typeof selection.agentId !== 'string' || !selection.agentId || typeof selection.expectedWorktreePath !== 'string' || !selection.expectedWorktreePath) {
    throw new GitTargetError(400, 'git_target_required');
  }
  const agent = (await agents()).find((a) => a.id === selection.agentId);
  if (!agent) throw new GitTargetError(404, 'agent_not_found');
  const cwd = agent.worktreePath || projectPath;
  // Compare the registration itself too: a moved registration must not pass via a path alias.
  if (cwd !== selection.expectedWorktreePath) throw new GitTargetError(409, 'git_target_changed');
  try {
    const canonical = await realpath(cwd);
    const registered = await worktrees();
    for (const entry of registered) {
      if (await realpath(entry.path).catch((): null => null) === canonical) {
        const current = (await agents()).find((a) => a.id === selection.agentId);
        if (!current || (current.worktreePath || projectPath) !== cwd) throw new GitTargetError(409, 'git_target_changed');
        return cwd;
      }
    }
  } catch (err) { if (err instanceof GitTargetError) throw err; /* Missing directory/registration is not evidence of the project root. */ }
  throw new GitTargetError(409, 'git_worktree_unavailable');
}
