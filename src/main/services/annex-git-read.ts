/**
 * Read-only git answers a paired controller needs beyond the plain project git
 * routes (#4669). The caller resolves the project and worktree (`cwd`) from the
 * host's own registrations; nothing here takes a folder from the request.
 */
import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import type { RemoteWorktreeEntry } from '../../shared/remote-worktree';
import * as gitService from './git-service';

export interface GitReadReply { status: number; body: unknown }

const refuse = (status: number, error: string): GitReadReply => ({ status, body: { error } });

/** The full sha `base` names in this repository, or why it can't be used. */
async function requireCommit(cwd: string, base: string): Promise<{ sha: string } | GitReadReply> {
  if (!/^[0-9a-f]{4,64}$/i.test(base)) return refuse(400, 'invalid_commit');
  const sha = await gitService.resolveCommitSha(cwd, base);
  return sha ? { sha } : refuse(404, 'commit_not_found');
}

const within = (root: string, target: string) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** Why `file` can't be read inside `cwd`, or null. Links are followed to where the read would land. */
async function refuseOutside(cwd: string, file: string): Promise<GitReadReply | null> {
  if (path.isAbsolute(file) || file.includes('\0')) return refuse(400, 'invalid_path');
  const root = path.resolve(cwd);
  let probe = path.resolve(root, file);
  if (probe === root || !within(root, probe)) return refuse(403, 'path_traversal');
  const rootReal = await realpath(root);
  // A deleted file has no real path: its nearest existing folder decides.
  for (;;) {
    try {
      return within(rootReal, await realpath(probe)) ? null : refuse(403, 'path_traversal');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // telemetry-exempt: a missing path is expected for deleted files; anything else refuses the read.
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return refuse(403, 'path_traversal');
      probe = path.dirname(probe);
    }
  }
}

/** A file at a run's start commit and now. The reply names the commit, so a controller can tell it was used. */
export async function readDiffSinceCommit(cwd: string, file: string, staged: boolean, base: string): Promise<GitReadReply> {
  const commit = await requireCommit(cwd, base);
  if (!('sha' in commit)) return commit;
  const outside = await refuseOutside(cwd, file);
  if (outside) return outside;
  return { status: 200, body: { ...await gitService.getFileDiff(cwd, file, staged, commit.sha), base: commit.sha } };
}

/** Line counts against a run's start commit, or against HEAD without one. */
export async function readNumstat(cwd: string, base: string | null): Promise<GitReadReply> {
  if (base === null) return { status: 200, body: await gitService.getDiffNumstat(cwd) };
  const commit = await requireCommit(cwd, base);
  if (!('sha' in commit)) return commit;
  return { status: 200, body: await gitService.getDiffNumstat(cwd, commit.sha) };
}

export async function readHeadSha(cwd: string): Promise<GitReadReply> {
  return { status: 200, body: { sha: await gitService.getHeadSha(cwd) } };
}

/** The repository's worktrees, each naming the agent that owns it: the only way a controller may open one. */
export async function readWorktrees(cwd: string, agents: ReadonlyArray<{ id: string; worktreePath?: string | null }>): Promise<GitReadReply> {
  const real = (folder: string) => realpath(folder).catch((): null => null);
  const owners = new Map<string, Required<Pick<RemoteWorktreeEntry, 'agentId' | 'agentRoot'>>>();
  for (const agent of agents) {
    const folder = agent.worktreePath && await real(agent.worktreePath);
    if (folder && !owners.has(folder)) owners.set(folder, { agentId: agent.id, agentRoot: agent.worktreePath! });
  }
  const entries: RemoteWorktreeEntry[] = await gitService.listWorktrees(cwd);
  return { status: 200, body: await Promise.all(entries.map(async (entry) => ({ ...entry, ...owners.get(await real(entry.path) ?? '') }))) };
}

/** The folder's GitHub repository as "owner/repo" only: the remote's address, and anything in it, stays here. */
export async function readGithubRepo(cwd: string): Promise<GitReadReply> {
  return { status: 200, body: { repo: await gitService.getGithubRepo(cwd) } };
}
