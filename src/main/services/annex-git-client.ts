/** Git in another computer's project: reads by name over the plain request, and changes over the operation client. */
import { isRecord } from '../../shared/records';
import { isValidRemoteWorktreeId, type RemoteGitListResult, type RemoteWorktreeEntry } from '../../shared/remote-worktree';
import type { GitNumstatEntry } from '../../shared/types';
import { bool, checked, count, listOf, optional, text, type HostSend, type Read } from './annex-host-call';

export interface GitOperationParams {
  operation: string;
  agentId?: string;
  expectedWorktreePath?: string;
  worktreeId?: string;
  path?: string;
  message?: string;
  branch?: string;
  hash?: string;
  file?: string;
  staged?: boolean;
  limit?: number;
  offset?: number;
  base?: string;
  pathScope?: 'repo' | 'cwd';
  counts?: boolean;
  isUntracked?: boolean;
  url?: string;
}

type ReadGit = (result: unknown, params: GitOperationParams) => unknown;

/** Entries, and whether there were more. An older host sends the bare list. */
const listAnswer = <T>(entry: Read<T>, error: string) => (result: unknown): RemoteGitListResult<T> => {
  const { entries, truncated } = isRecord(result) ? result : { entries: result, truncated: undefined };
  try {
    return { entries: listOf(entry)(entries), truncated: optional(bool)(truncated) === true };
  } catch {
    // telemetry-exempt: the caller is told; what the host sent is never repeated.
    throw new Error(error);
  }
};
const worktreeId: Read<string> = (value) => {
  if (!isValidRemoteWorktreeId(value)) throw new Error('invalid_worktree_id');
  return value;
};
/** One text field of an answer, or null when it isn't of the expected form. */
const field = (name: string, form: RegExp): ReadGit => (result) => {
  const value = isRecord(result) ? result[name] : undefined;
  return typeof value === 'string' && form.test(value) ? value : null;
};
const asSent: ReadGit = (result) => result;

/** An older host ignores `base` and answers against HEAD: never pass that off as the run's changes. */
const diffAnswer: ReadGit = (result, { base }) => {
  const used = isRecord(result) ? result.base : undefined;
  if (base !== undefined && (typeof used !== 'string' || !used.toLowerCase().startsWith(base.toLowerCase()))) {
    throw new Error('This computer’s Clubhouse can’t show changes since a run started.');
  }
  return result;
};

/** Every read, and what is made of its answer. Any other operation is a change. */
const GIT_READS = new Map<string, ReadGit>([
  ...['info', 'log', 'show-commit', 'commit-diff', 'branch-changes', 'branch-log', 'branch-file-patch', 'pull-request-info'].map((name): [string, ReadGit] => [name, asSent]),
  ['diff', diffAnswer],
  ['head-sha', field('sha', /^[0-9a-f]{7,64}$/i)],
  // Used to build links, so only the "owner/repo" shape is accepted from the host.
  ['github-repo', field('repo', /^[\w.-]+\/[\w.-]+$/)],
  ['diff-numstat', listAnswer(checked<GitNumstatEntry>({ path: text, added: count, removed: count, binary: bool }), 'Invalid git diff-numstat response')],
  ['list-worktrees', listAnswer(checked<RemoteWorktreeEntry>({
    path: text, label: text, branch: text, isBare: bool, worktreeId: optional(worktreeId), displayPath: optional(text), isMain: optional(bool), agentId: optional(text), agentRoot: optional(text),
  }), 'Invalid git worktrees response')],
]);
const READ_PARAMS = ['agentId', 'expectedWorktreePath', 'worktreeId', 'limit', 'offset', 'file', 'staged', 'hash', 'base', 'pathScope', 'counts'] as const;

/** `change` sends a write whose outcome can be looked up afterwards. */
export function gitCalls(send: HostSend, change: (machine: string, path: string, body: Record<string, unknown>) => Promise<unknown>) {
  return {
    async requestGitOperation(fingerprint: string, projectId: string, params: GitOperationParams): Promise<unknown> {
      const { operation, path, message, branch, agentId, expectedWorktreePath, isUntracked, url } = params;
      if (params.worktreeId !== undefined) {
        if (agentId !== undefined || expectedWorktreePath !== undefined) throw new Error('git_target_conflict');
        worktreeId(params.worktreeId);
      }
      const route = `/api/v1/projects/${encodeURIComponent(projectId)}/git/${operation}`;
      const read = GIT_READS.get(operation);
      if (read) {
        const query = new URLSearchParams(READ_PARAMS.flatMap((key) => (params[key] === undefined ? [] : [[key, String(params[key])]]))).toString();
        return read(await send(fingerprint, 'GET', query ? `${route}?${query}` : route), params);
      }
      return change(fingerprint, route, {
        path, message, branch, agentId, expectedWorktreePath, ...(params.worktreeId !== undefined && { worktreeId: params.worktreeId }), isUntracked, url,
      });
    },
  };
}
