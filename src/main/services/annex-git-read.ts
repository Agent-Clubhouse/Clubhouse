/**
 * Read-only git answers a paired controller needs beyond the plain project git
 * routes (#4669). The caller resolves the project and worktree (`cwd`) from the
 * host's own registrations; nothing here takes a folder from the request.
 */
import { access, constants, lstat, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import type { RemoteWorktreeEntry } from '../../shared/remote-worktree';
import * as gitService from './git-service';
import { readOnlyWorktreeFile } from './read-only-worktree-file';

export interface GitReadReply { status: number; body: unknown }

const refuse = (status: number, error: string): GitReadReply => ({ status, body: { error } });

/** The full sha `base` names in this repository, or why it can't be used. */
async function requireCommit(cwd: string, base: string): Promise<{ sha: string } | GitReadReply> {
  if (!/^[0-9a-f]{4,64}$/i.test(base)) return refuse(400, 'invalid_commit');
  const sha = await gitService.resolveCommitSha(cwd, base);
  return sha ? { sha } : refuse(404, 'commit_not_found');
}

const within = (root: string, target: string) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** The largest working copy a diff carries; a bigger reply wouldn't cross the connection. */
const MAX_WORKING_BYTES = 32 * 1024 * 1024;

/** A file inside the run folder, found before git is asked anything. `relative` has no links; null means there is no file. */
interface Spot { root: string; folder: string; relative: string | null }

const folderIdentity = async (folder: string) => {
  const stat = await lstat(folder, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.isDirectory()}`;
};

/** Where `file` is inside `cwd`, or why it can't be read. Links are followed to where the read would land. */
async function locate(cwd: string, file: string): Promise<Spot | GitReadReply> {
  if (path.isAbsolute(file) || file.includes('\0')) return refuse(400, 'invalid_path');
  const root = path.resolve(cwd);
  const target = path.resolve(root, file);
  if (target === root || !within(root, target)) return refuse(403, 'path_traversal');
  const rootReal = await realpath(root).catch((): null => null);
  const folder = rootReal && await folderIdentity(rootReal).catch((): null => null);
  if (!rootReal || !folder) return refuse(403, 'path_traversal');
  // A deleted file has no real path: its nearest existing folder decides.
  for (let probe = target; ; probe = path.dirname(probe)) {
    try {
      const real = await realpath(probe);
      if (!within(rootReal, real)) return refuse(403, 'path_traversal');
      // A file that can't be read is refused rather than shown as empty, staged or not.
      if (probe === target) await access(real, constants.R_OK);
      const relative = probe === target ? path.relative(rootReal, real).split(path.sep).join('/') : '';
      return { root: rootReal, folder, relative: relative || null };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // telemetry-exempt: a missing path is expected for deleted files; anything else refuses the read.
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return refuse(403, 'path_traversal');
      // A link that leads nowhere is not a deleted file.
      if ((await lstat(probe).catch((): null => null))?.isSymbolicLink()) return refuse(403, 'path_traversal');
    }
  }
}

/** Whether the run folder is still the one `locate` found. */
const unmoved = async (spot: Spot) => await folderIdentity(spot.root).catch((): null => null) === spot.folder;

/**
 * The working copy, read through a pinned handle that follows no link and checks the identity of every folder
 * down to the file: a path that changed since `locate` is refused. The run folder itself is compared before and
 * after, so a same-user swap of it and back again within that window remains possible.
 */
async function readWorking(spot: Spot): Promise<{ text: string } | GitReadReply> {
  if (spot.relative === null) return { text: '' };
  if (!await unmoved(spot)) return refuse(403, 'path_traversal');
  const read = await readOnlyWorktreeFile(spot.root, spot.relative, MAX_WORKING_BYTES);
  if (!await unmoved(spot)) return refuse(403, 'path_traversal');
  switch (read.state) {
    case 'ok': return { text: read.bytes.toString('utf-8') };
    case 'missing':
    case 'directory': return { text: '' };
    case 'too-large': return refuse(413, 'file_too_large');
    case 'unsafe': return refuse(403, 'path_traversal');
    default: return refuse(409, 'file_changed');
  }
}

type FileDiff = { original: string; modified: string };

/** Both sides of a diff, the working copy read from `spot`, with the run folder still the one it was found in. */
async function diffFrom(spot: Spot, cwd: string, file: string, staged: boolean, base?: string): Promise<{ diff: FileDiff } | GitReadReply> {
  const refusals: GitReadReply[] = [];
  const diff = await gitService.getFileDiff(cwd, file, staged, base, async () => {
    const working = await readWorking(spot);
    if ('text' in working) return working.text;
    refusals.push(working);
    return '';
  });
  if (refusals.length) return refusals[0];
  if (!await unmoved(spot)) return refuse(403, 'path_traversal');
  return { diff };
}

/** A file at HEAD and now, in the working tree or the index. */
export async function readDiff(cwd: string, file: string, staged: boolean): Promise<GitReadReply> {
  const spot = await locate(cwd, file);
  if (!('root' in spot)) return spot;
  const read = await diffFrom(spot, cwd, file, staged);
  return 'diff' in read ? { status: 200, body: read.diff } : read;
}

/** A file at a run's start commit and now. The reply names the commit, so a controller can tell it was used. */
export async function readDiffSinceCommit(cwd: string, file: string, staged: boolean, base: string): Promise<GitReadReply> {
  const spot = await locate(cwd, file);
  if (!('root' in spot)) return spot;
  const commit = await requireCommit(cwd, base);
  if (!('sha' in commit)) return commit;
  const read = await diffFrom(spot, cwd, file, staged, commit.sha);
  return 'diff' in read ? { status: 200, body: { ...read.diff, base: commit.sha } } : read;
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
