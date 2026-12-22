/**
 * One Git status poll per folder, shared by every view of it (#5457).
 *
 * The Git project tab and any number of Git canvas cards can show the same
 * repository. They subscribe here by target, so a target has one interval and
 * at most one `info()` read in flight, and every view gets every result. The
 * poll ends when its last view unsubscribes.
 */
import type { GitInfo } from '../../../../shared/types';
import { createGitOps, isRemoteProjectId, type RemoteGitOps } from './remote-git';

export const GIT_POLL_INTERVAL_MS = 3000;

export interface GitTarget {
  /** Equal for two views only when they read the same repository the same way. */
  key: string;
  git: RemoteGitOps;
}

/** Takes the arguments of `createGitOps`, so the key can't drift from what is read. */
export function createGitTarget(projectPath: string, projectId?: string, agentId?: string, blocked = false, worktreeId?: string): GitTarget {
  const git = createGitOps(projectPath, projectId, agentId, blocked, worktreeId);
  return { key: targetKey(projectPath, projectId, agentId, blocked, worktreeId), git };
}

function targetKey(projectPath: string, projectId: string | undefined, agentId: string | undefined, blocked: boolean, worktreeId: string | undefined): string {
  // A blocked selection only ever rejects; it must not share with a readable one.
  if (blocked) return JSON.stringify(['blocked', projectId, projectPath]);
  if (projectId && isRemoteProjectId(projectId)) {
    // The namespaced ID carries the host and its project. The path reaches the
    // host only with an agent (`expectedWorktreePath`).
    if (worktreeId !== undefined) return JSON.stringify(['remote', projectId, 'worktree', worktreeId]);
    if (agentId) return JSON.stringify(['remote', projectId, 'agent', agentId, projectPath]);
    return JSON.stringify(['remote', projectId, 'root']);
  }
  // Local reads depend on the folder alone. A trailing separator is the same folder.
  const folder = projectPath.replace(/(?<=[^/\\:])[/\\]+$/, '');
  return JSON.stringify(folder ? ['local', folder] : ['local', '', projectId]);
}

interface Subscriber {
  git: RemoteGitOps;
  onInfo: (info: GitInfo) => void;
}

interface Poll {
  subscribers: Set<Subscriber>;
  latest: GitInfo | null;
  reading: boolean;
  /** A refresh arrived during a read, which may predate the change it is for. */
  readAgain: boolean;
  stop: () => void;
}

const polls = new Map<string, Poll>();

/** Reads once and delivers to every view. Does nothing while a read is in flight. */
async function read(key: string, poll: Poll): Promise<void> {
  if (document.hidden || poll.reading) return;
  const source: Subscriber | undefined = poll.subscribers.values().next().value;
  if (!source) return;
  poll.reading = true;
  try {
    const info: GitInfo = await source.git.info();
    if (polls.get(key) !== poll) return;
    poll.latest = info;
    for (const subscriber of poll.subscribers) subscriber.onInfo(info);
  } catch {
    // A failed read leaves the views as they are; the next tick reads again.
  } finally {
    poll.reading = false;
    if (poll.readAgain) {
      poll.readAgain = false;
      void read(key, poll);
    }
  }
}

function startPoll(key: string): Poll {
  const poll: Poll = { subscribers: new Set(), latest: null, reading: false, readAgain: false, stop: () => {} };
  const tick = () => { void read(key, poll); };
  const timer = setInterval(tick, GIT_POLL_INTERVAL_MS);
  document.addEventListener('visibilitychange', tick);
  poll.stop = () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', tick);
    poll.subscribers.clear();
    polls.delete(key);
  };
  polls.set(key, poll);
  return poll;
}

/**
 * Receive the target's status until the returned function is called. A view
 * joining a running poll gets its last result at once, and a fresh read follows.
 */
export function subscribeGitStatus(target: GitTarget, onInfo: (info: GitInfo) => void): () => void {
  const poll = polls.get(target.key) ?? startPoll(target.key);
  const subscriber: Subscriber = { git: target.git, onInfo };
  poll.subscribers.add(subscriber);
  if (poll.latest) onInfo(poll.latest);
  void read(target.key, poll);
  return () => {
    if (poll.subscribers.delete(subscriber) && poll.subscribers.size === 0) poll.stop();
  };
}

/**
 * Read again now for every view of the target, after a Git operation or on
 * Retry. A read already in flight is followed by one more.
 */
export function refreshGitStatus(target: GitTarget): void {
  const poll = polls.get(target.key);
  if (!poll) return;
  if (poll.reading) poll.readAgain = true;
  else void read(target.key, poll);
}

/** Ends every poll: plugin deactivation, and between tests. */
export function resetGitStatusPolls(): void {
  for (const poll of [...polls.values()]) poll.stop();
}
