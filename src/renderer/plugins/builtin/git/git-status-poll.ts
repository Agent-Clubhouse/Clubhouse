/**
 * One Git status poll per folder, shared by every view of it (#5457).
 *
 * The Changes review and any number of Git canvas cards can show the same
 * repository. They subscribe here by target, so a target has one interval and
 * at most one `info()` read in flight. Only visible views receive updates.
 * The interval stops when the last visible view leaves.
 */
import type { GitInfo, GitStatusFile } from '../../../../shared/types';
import { createGitOps, isRemoteProjectId, type RemoteGitOps } from './remote-git';

export const GIT_POLL_INTERVAL_MS = 3000;

export interface GitTarget {
  /** Equal for two views only when they read the same repository the same way. */
  key: string;
  git: RemoteGitOps;
}

/** Takes the arguments of `createGitOps`, so the key can't drift from what is read. */
export function createGitTarget(projectPath: string, projectId?: string, agentId?: string, worktreeId?: string): GitTarget {
  const git = createGitOps(projectPath, projectId, agentId, worktreeId);
  return { key: targetKey(projectPath, projectId, agentId, worktreeId), git };
}

function targetKey(projectPath: string, projectId: string | undefined, agentId: string | undefined, worktreeId: string | undefined): string {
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
  /** Told when a read fails before any has succeeded, so nothing stays "reading" for good. */
  onFail?: () => void;
}

interface ActivePoll {
  subscribers: Set<Subscriber>;
  latest: GitInfo | null;
  stop: () => void;
}

interface Poll {
  /** All mounted views, including cards waiting to enter the viewport. */
  subscriptions: Set<() => void>;
  active?: ActivePoll;
  reading: boolean;
  /** A refresh arrived during a read, which may predate the change it is for. */
  readAgain: boolean;
}

const polls = new Map<string, Poll>();

/** Compare once per target, in Git's order, before sharing the list with all views. */
function sameFiles(a: GitStatusFile[], b: GitStatusFile[]): boolean {
  return a.length === b.length && a.every((file, i) => {
    const next = b[i];
    return file.path === next.path && file.origPath === next.origPath && file.status === next.status
      && file.staged === next.staged && file.hiddenByGit === next.hiddenByGit;
  });
}

/** Reads once and delivers to every visible view. */
async function read(poll: Poll): Promise<void> {
  const active = poll.active;
  if (!active || document.hidden || poll.reading) return;
  const source: Subscriber | undefined = active.subscribers.values().next().value;
  if (!source) return;
  poll.reading = true;
  try {
    const result: GitInfo = await source.git.info();
    if (poll.active !== active) return;
    // File contents can change even if status did not. Each read still drives
    // the selected diff and counts toward dropping a missing selection.
    const previous = active.latest?.status;
    const info = previous && result?.status && previous !== result.status && sameFiles(previous, result.status)
      ? { ...result, status: previous } : result;
    active.latest = info;
    for (const subscriber of active.subscribers) subscriber.onInfo(info);
  } catch {
    // telemetry-exempt: a view with an answer keeps it; one with none is told, and the next tick reads again.
    if (poll.active === active && !active.latest) for (const subscriber of active.subscribers) subscriber.onFail?.();
  } finally {
    poll.reading = false;
    // The last card may have left and returned during the read. Discard the
    // pre-pan result and let the new visible group read once, without overlap.
    if (poll.readAgain || poll.active !== active) {
      poll.readAgain = false;
      void read(poll);
    }
  }
}

function startPoll(poll: Poll): ActivePoll {
  const tick = () => { void read(poll); };
  const timer = setInterval(tick, GIT_POLL_INTERVAL_MS);
  document.addEventListener('visibilitychange', tick);
  return {
    subscribers: new Set(),
    latest: null,
    stop() {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    },
  };
}

/**
 * Receive the target's status until the returned function is called. A view
 * joining a running poll gets its last result at once, and a fresh read follows.
 * Canvas cards supply their element to pause while offscreen (#4450).
 */
export function subscribeGitStatus(target: GitTarget, onInfo: (info: GitInfo) => void, card?: Element | null, onFail?: () => void): () => void {
  const poll: Poll = polls.get(target.key) ?? { subscriptions: new Set(), reading: false, readAgain: false };
  polls.set(target.key, poll);
  const subscriber: Subscriber = { git: target.git, onInfo, onFail };
  const show = () => {
    const active = poll.active ??= startPoll(poll);
    if (active.subscribers.has(subscriber)) return;
    active.subscribers.add(subscriber);
    if (active.latest) onInfo(active.latest);
    void read(poll);
  };
  const hide = () => {
    const active = poll.active;
    if (active?.subscribers.delete(subscriber) && active.subscribers.size === 0) {
      active.stop();
      poll.active = undefined;
    }
  };
  let observer: IntersectionObserver | undefined;
  const unsubscribe = () => {
    if (!poll.subscriptions.delete(unsubscribe)) return;
    observer?.disconnect();
    hide();
    if (!poll.subscriptions.size) polls.delete(target.key);
  };
  poll.subscriptions.add(unsubscribe);
  if (card && typeof IntersectionObserver === 'function') {
    observer = new IntersectionObserver(entries => {
      if (!poll.subscriptions.has(unsubscribe) || !entries.length) return;
      if (entries[entries.length - 1].isIntersecting) show();
      else hide();
    });
    observer.observe(card);
  } else {
    show();
  }
  return unsubscribe;
}

/**
 * Read again now for every view of the target, after a Git operation or on
 * Retry. A read already in flight is followed by one more.
 */
export function refreshGitStatus(target: GitTarget): void {
  const poll = polls.get(target.key);
  if (!poll?.active) return;
  if (poll.reading) poll.readAgain = true;
  else void read(poll);
}

/** Ends every poll: plugin deactivation, and between tests. */
export function resetGitStatusPolls(): void {
  for (const poll of polls.values()) {
    for (const unsubscribe of poll.subscriptions) unsubscribe();
  }
}
